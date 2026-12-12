import asyncio
import hashlib
import json
import logging
import re
import secrets
import shutil
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import uvicorn
from fastapi import (
    Depends,
    FastAPI,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
)
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import Field

from . import __version__
from .adapters.mineru import result_markdown
from .config import Settings
from .examples import embed_sample, parse_sample, publish_sample
from .models import (
    Asset,
    CompletedQuery,
    ContextRequest,
    ContextResponse,
    Document,
    DocumentClassification,
    DocumentTask,
    EmbeddingExample,
    IndexOutput,
    IndexRequest,
    IntentRequest,
    IntentTrace,
    MilvusExample,
    MinerUExample,
    PublishedLink,
    RetrievalRequest,
    ServiceError,
    StrictModel,
)
from .repository import Repository
from .runtime import Runtime
from .service_config import (
    LOOPBACK,
    SERVICE_NAMES,
    ServiceConfiguration,
    ServiceName,
    ServiceOptions,
    ServiceState,
    mineru_target_version,
)


class LinkIndexRequest(IndexRequest):
    document_id: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")


class DocumentSummary(StrictModel):
    items: list[Document]


class TaskSummary(StrictModel):
    items: list[DocumentTask]


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings()
    repository = Repository(settings.data_dir)
    runtime = Runtime(settings, repository)
    public = settings.data_dir / "public"
    public.mkdir(parents=True, exist_ok=True)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        repository.recover()
        try:
            with ThreadPoolExecutor(max_workers=1, thread_name_prefix="parse") as executor:
                app.state.executor = executor
                for document in repository.list():
                    if document.status == "queued":
                        executor.submit(runtime.convert, document.document_id)
                yield
        finally:
            runtime.pipeline.vectors.close()

    app = FastAPI(title="MultiParseRAG", version=__version__, lifespan=lifespan)
    app.state.pipeline = runtime.pipeline
    app.state.repository = repository
    app.state.settings = settings

    @app.exception_handler(ServiceError)
    async def service_error(_request, exc: ServiceError):
        content = {"detail": exc.message}
        if exc.intent_trace:
            content["intent_trace"] = exc.intent_trace.model_dump()
        return JSONResponse(status_code=exc.status_code, content=content)

    def authorize(request: Request):
        expected = settings.api_key.get_secret_value()
        provided = request.headers.get("X-API-Key", "")
        if expected and not secrets.compare_digest(provided.encode(), expected.encode()):
            raise HTTPException(401, "需要有效的 X-API-Key。")

    auth = [Depends(authorize)]

    def configuration_editable(request: Request) -> bool:
        origin = request.headers.get("Origin")
        return (
            runtime.editable
            and request.client is not None
            and request.client.host in LOOPBACK
            and request.url.hostname in LOOPBACK
            and request.headers.get("Sec-Fetch-Site") != "cross-site"
            and (origin is None or urlsplit(origin).netloc == request.url.netloc)
        )

    def get_document(document_id: UUID) -> Document:
        doc = repository.get(str(document_id))
        if doc is None:
            raise HTTPException(404, "文档不存在。")
        return doc

    @app.get("/healthz")
    def health():
        return {"status": "ok", "version": __version__}

    @app.get("/api/v1/status", dependencies=auth)
    def status():
        pipeline = runtime.pipeline
        current = pipeline.settings
        checks = pipeline.services.states
        return {
            "version": __version__,
            "storage_backend": current.storage_backend,
            "mineru_mode": current.mineru_mode,
            "mineru_target_version": mineru_target_version(current),
            "mineru_configured": current.mineru_mode == "http"
            or "mineru" in pipeline.services.managed
            or bool(shutil.which(pipeline.parser.command)),
            "milvus_configured": bool(current.dataset_ids),
            "embedding_configured": bool(current.embedding_model),
            "dataset_ids": current.dataset_ids,
            "max_upload_mb": settings.max_upload_mb,
            "connectivity_verified": all(
                name in checks and checks[name].status == "ready" for name in SERVICE_NAMES
            ),
        }

    @app.get("/api/v1/services", response_model=ServiceConfiguration, dependencies=auth)
    def service_configuration(request: Request):
        return runtime.configuration(configuration_editable(request))

    @app.put("/api/v1/services", response_model=ServiceConfiguration, dependencies=auth)
    def save_service_configuration(request: Request, body: ServiceOptions):
        if not configuration_editable(request):
            raise HTTPException(403, "请从本机工作台编辑服务配置。")
        runtime.configure(body)
        app.state.pipeline = runtime.pipeline
        return runtime.configuration(True)

    def run_service(name: ServiceName, perform):
        with runtime.operation() as pipeline:
            services = pipeline.services
            services.report(name, "working", "正在准备服务")
            try:
                services.ensure(name)
                services.report(name, "working", "正在检查服务")
                result = perform(pipeline)
            except ServiceError as exc:
                services.report(name, "failed", exc.message)
                raise
            services.report(name, "ready", result if isinstance(result, str) else "连接已验证")
            return result

    @app.post("/api/v1/services/{name}/prepare", response_model=ServiceState, dependencies=auth)
    def prepare_service(name: ServiceName):
        def verify(pipeline):
            if name == "mineru":
                return pipeline.parser.check_ready()
            if name == "minio":
                return pipeline.storage.check_ready()
            if name == "milvus":
                return pipeline.vectors.check_ready()
            embeddings = pipeline.vectors.embeddings
            vector = embeddings.embed(["服务连接检查"])[0]
            return f"{embeddings.model} · {len(vector)} 维向量"

        return ServiceState(status="ready", detail=run_service(name, verify))

    @app.post(
        "/api/v1/examples/mineru", response_model=MinerUExample, dependencies=auth, deprecated=True
    )
    async def mineru_example(request: Request):
        task = request.app.state.executor.submit(
            run_service, "mineru", lambda pipeline: parse_sample(pipeline.parser)
        )
        return await asyncio.wrap_future(task)

    @app.post("/api/v1/examples/minio", response_model=Asset, dependencies=auth, deprecated=True)
    def minio_example():
        return run_service("minio", lambda pipeline: publish_sample(pipeline.storage))

    @app.post(
        "/api/v1/examples/milvus", response_model=MilvusExample, dependencies=auth, deprecated=True
    )
    def milvus_example():
        return run_service("milvus", lambda pipeline: pipeline.vectors.run_example())

    @app.post(
        "/api/v1/examples/embeddings",
        response_model=EmbeddingExample,
        dependencies=auth,
        deprecated=True,
    )
    def embedding_example():
        return run_service("embeddings", lambda pipeline: embed_sample(pipeline.vectors.embeddings))

    @app.post("/api/v1/documents", status_code=202, response_model=Document, dependencies=auth)
    async def ingest(
        request: Request,
        file: Annotated[UploadFile, File()],
        metadata: Annotated[str, Form()] = "{}",
        department: Annotated[str, Form(max_length=80)] = "",
        document_type: Annotated[str, Form(max_length=80)] = "",
        title: Annotated[str, Form(max_length=160)] = "",
        author: Annotated[str, Form(max_length=160)] = "",
        source: Annotated[str, Form(max_length=400)] = "",
        tags: Annotated[str, Form(max_length=500)] = "",
        description: Annotated[str, Form(max_length=1200)] = "",
        metadata_key: Annotated[list[str] | None, Form()] = None,
        metadata_value: Annotated[list[str] | None, Form()] = None,
    ):
        try:
            attributes = json.loads(metadata)
            if not isinstance(attributes, dict) or len(metadata.encode("utf-8")) > 16384:
                raise ValueError
        except ValueError as exc:
            raise HTTPException(422, "metadata 必须为不超过 16 KiB 的 JSON 对象。") from exc
        fields = {
            "department": department.strip(),
            "type": document_type.strip(),
            "title": title.strip(),
            "author": author.strip(),
            "source": source.strip(),
            "tags": list(
                dict.fromkeys(tag.strip() for tag in re.split(r"[,，]", tags) if tag.strip())
            ),
            "description": description.strip(),
        }
        attributes.update({name: value for name, value in fields.items() if value})
        keys, values = metadata_key or [], metadata_value or []
        if len(keys) != len(values) or len(keys) > 16:
            raise HTTPException(422, "最多填写 16 个自定义字段，每项需要名称和值。")
        for key, value in zip(keys, values, strict=True):
            key, value = key.strip(), value.strip()
            if not key or not value or len(key) > 64 or len(value) > 2000:
                raise HTTPException(422, "自定义字段需要名称和值，名称最多 64 字，值最多 2000 字。")
            if key in fields or key in attributes:
                raise HTTPException(422, "元数据字段名重复，请使用其他名称。")
            attributes[key] = value
        if len(json.dumps(attributes, ensure_ascii=False).encode("utf-8")) > 16384:
            raise HTTPException(422, "元数据合计不能超过 16 KiB。")
        name = (file.filename or "").replace("\\", "/").rsplit("/", 1)[-1]
        if not name.lower().endswith(".pdf") or len(name) > 255:
            raise HTTPException(415, "v0.0.1 接收 PDF 文件。")
        document_id = str(uuid4())
        work = runtime.pipeline.directory(document_id)
        work.mkdir(parents=True)
        digest = hashlib.sha256()
        size = 0
        try:
            with (work / "source.pdf").open("wb") as handle:
                first = True
                while chunk := await file.read(1024 * 1024):
                    if first and not chunk.startswith(b"%PDF-"):
                        raise HTTPException(415, "文件内容缺少 PDF 签名。")
                    first = False
                    size += len(chunk)
                    if size > settings.max_upload_mb * 1024 * 1024:
                        raise HTTPException(413, "文件超过上传大小限制。")
                    digest.update(chunk)
                    handle.write(chunk)
            if size == 0:
                raise HTTPException(415, "PDF 文件为空。")
            document = Document(
                document_id=document_id,
                filename=name,
                source_sha256=digest.hexdigest(),
                source_size_bytes=size,
                metadata=attributes,
            )
            repository.save(document)
        except Exception:
            shutil.rmtree(work, ignore_errors=True)
            raise
        finally:
            await file.close()
        request.app.state.executor.submit(runtime.convert, document_id)
        return document

    @app.get("/api/v1/documents", response_model=DocumentSummary, dependencies=auth)
    def list_documents():
        # Small-volume starter catalog. Pagination is planned before larger deployments.
        return {"items": repository.list()}

    @app.get("/api/v1/tasks", response_model=TaskSummary, dependencies=auth)
    def list_tasks():
        return {"items": repository.list_tasks()}

    @app.get("/api/v1/documents/{document_id}", response_model=Document, dependencies=auth)
    def read_document(document_id: UUID):
        return get_document(document_id)

    @app.patch(
        "/api/v1/documents/{document_id}/classification", response_model=Document, dependencies=auth
    )
    def classify_document(document_id: UUID, body: DocumentClassification):
        with repository.lock:
            doc = get_document(document_id)
            if doc.status == "deleting":
                raise HTTPException(409, "任务正在删除。")
            attributes = doc.metadata.copy()
            for field, value in body.model_dump(exclude_unset=True).items():
                key = "type" if field == "document_type" else field
                if value.strip():
                    attributes[key] = value.strip()
                else:
                    attributes.pop(key, None)
            return repository.update(str(document_id), metadata=attributes)

    @app.delete("/api/v1/documents/{document_id}", status_code=204, dependencies=auth)
    def remove_document(document_id: UUID):
        with runtime.operation() as pipeline:
            pipeline.delete(str(document_id))
        return Response(status_code=204)

    @app.get(
        "/api/v1/documents/{document_id}/source",
        response_class=FileResponse,
        responses={200: {"content": {"application/pdf": {}}}},
        dependencies=auth,
    )
    def download_source(document_id: UUID):
        doc = get_document(document_id)
        path = runtime.pipeline.directory(doc.document_id) / "source.pdf"
        if doc.status == "deleting" or not path.is_file():
            raise HTTPException(404, "源文件不可用。")
        return FileResponse(path, media_type="application/pdf", filename=doc.filename)

    @app.get(
        "/api/v1/documents/{document_id}/parser-markdown",
        response_class=FileResponse,
        responses={200: {"content": {"text/plain": {}}}},
        dependencies=auth,
    )
    def parser_markdown(document_id: UUID):
        doc = get_document(document_id)
        if doc.status == "deleting" or not doc.parser:
            raise HTTPException(409, "MinerU 解析结果尚不可用。")
        try:
            path = result_markdown(runtime.pipeline.directory(doc.document_id) / "raw")
        except ServiceError as exc:
            raise HTTPException(404, "未找到保存的 MinerU Markdown。") from exc
        return FileResponse(path, media_type="text/plain")

    @app.get(
        "/api/v1/documents/{document_id}/parser-archive",
        response_class=FileResponse,
        responses={200: {"content": {"application/zip": {}}}},
        dependencies=auth,
    )
    def download_parser_archive(document_id: UUID):
        doc = get_document(document_id)
        path = runtime.pipeline.directory(doc.document_id) / "mineru.zip"
        if doc.status == "deleting" or not doc.parser or not path.is_file():
            raise HTTPException(404, "MinerU 结果包不可用。")
        return FileResponse(
            path, media_type="application/zip", filename=f"{Path(doc.filename).stem}-mineru.zip"
        )

    @app.get("/api/v1/documents/{document_id}/markdown", dependencies=auth)
    def download_markdown(document_id: UUID):
        doc = get_document(document_id)
        if doc.status != "ready":
            raise HTTPException(409, "Markdown 尚未生成。")
        return FileResponse(
            runtime.pipeline.directory(str(document_id)) / "document.md",
            media_type="text/markdown",
            filename=f"{Path(doc.filename).stem}.md",
        )

    @app.get(
        "/api/v1/documents/{document_id}/published-markdown",
        response_model=PublishedLink,
        dependencies=auth,
    )
    def published_markdown(document_id: UUID):
        doc = get_document(document_id)
        if doc.status != "ready" or not doc.markdown_object:
            raise HTTPException(404, "该文档尚未将 Markdown 发布到 MinIO。")
        with runtime.operation() as pipeline:
            pipeline.services.ensure("minio")
            return pipeline.storage.markdown_link(doc.markdown_object)

    @app.post("/api/v1/documents/{document_id}/retry", response_model=Document, dependencies=auth)
    def retry(document_id: UUID, request: Request):
        with repository.lock:
            doc = get_document(document_id)
            if doc.status != "failed":
                raise HTTPException(409, "仅失败任务可以重试。")
            doc = repository.update(str(document_id), status="queued", error=None)
        request.app.state.executor.submit(runtime.convert, str(document_id))
        return doc

    @app.post("/api/v1/documents/{document_id}/index", response_model=Document, dependencies=auth)
    def index(document_id: UUID, body: IndexRequest):
        get_document(document_id)
        with runtime.operation() as pipeline:
            return pipeline.index(str(document_id), body.dataset_id, body.chunk_size)

    @app.get(
        "/api/v1/documents/{document_id}/index/chunks",
        response_model=IndexOutput,
        dependencies=auth,
    )
    def index_chunks(
        document_id: UUID,
        offset: Annotated[int, Query(ge=0)] = 0,
        limit: Annotated[int, Query(ge=1, le=20)] = 8,
    ):
        return runtime.pipeline.index_output(get_document(document_id), offset, limit)

    @app.post(
        "/api/v1/documents/{document_id}/index/refresh", response_model=Document, dependencies=auth
    )
    def refresh_index(document_id: UUID):
        get_document(document_id)
        with runtime.operation() as pipeline:
            return pipeline.refresh_index(str(document_id))

    @app.post(
        "/api/v1/documents/{document_id}/index/link",
        status_code=409,
        dependencies=auth,
        deprecated=True,
    )
    def link_index(document_id: UUID, body: LinkIndexRequest):
        get_document(document_id)
        raise HTTPException(409, "历史 RAGFlow 关联已停用，请通过 /index 提交 Milvus 索引。")

    @app.post("/api/v1/intent", response_model=IntentTrace, dependencies=auth)
    def inspect_intent(body: IntentRequest):
        with runtime.operation() as pipeline:
            return pipeline.intent.analyze(body)

    @app.post("/api/v1/intent/check", response_model=IntentTrace, dependencies=auth)
    def check_intent(request: Request):
        if not configuration_editable(request):
            raise HTTPException(403, "请从本机工作台测试意图分析 API。")
        with runtime.operation() as pipeline:
            return pipeline.intent.analyze(
                IntentRequest(query="请概括这份文档的主要结论。"), require_model=True
            )

    @app.post(
        "/api/v1/documents/{document_id}/query", response_model=CompletedQuery, dependencies=auth
    )
    def query_document(document_id: UUID, body: RetrievalRequest):
        get_document(document_id)
        with runtime.operation() as pipeline:
            return pipeline.query_document(str(document_id), body)

    @app.get(
        "/api/v1/documents/{document_id}/query", response_model=CompletedQuery, dependencies=auth
    )
    def read_last_query(document_id: UUID):
        doc = get_document(document_id)
        if doc.status == "deleting" or not doc.last_query:
            raise HTTPException(404, "此文件暂无检索记录。")
        return doc.last_query

    @app.post("/api/v1/context", response_model=ContextResponse, dependencies=auth)
    def context(body: ContextRequest):
        with runtime.operation() as pipeline:
            return pipeline.context(body)

    static = Path(__file__).parent / "static"
    app.mount("/static", StaticFiles(directory=static), name="static")
    app.mount("/assets", StaticFiles(directory=public, follow_symlink=False), name="assets")

    @app.get("/", response_class=HTMLResponse, include_in_schema=False)
    def index_page():
        html = (static / "index.html").read_text(encoding="utf-8")
        for name in ("app.js", "style.css"):
            version = hashlib.sha256((static / name).read_bytes()).hexdigest()[:12]
            url = f"/static/{name}"
            html = html.replace(url, f"{url}?v={version}")
        return HTMLResponse(html, headers={"Cache-Control": "no-cache"})

    return app


def run():
    settings = Settings()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    uvicorn.run(create_app(settings), host=settings.host, port=settings.port, workers=1)


if __name__ == "__main__":
    run()
