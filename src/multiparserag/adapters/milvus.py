import re
from hashlib import sha256
from itertools import islice
from threading import Lock
from uuid import uuid4

from grpc import RpcError
from pymilvus import DataType, MilvusClient
from pymilvus.client.types import LoadState
from pymilvus.exceptions import MilvusException

from ..config import Settings
from ..models import (
    CHUNK_LENGTH,
    MAX_CHUNK_LENGTH,
    ContextRequest,
    Document,
    MilvusExample,
    MilvusExampleHit,
    MilvusExampleRecord,
    ServiceError,
)
from .embeddings import Embeddings

RPC_TIMEOUT = 30
EMBEDDING_BATCH_SIZE = 32


def split_markdown(markdown: str, chunk_size: int = CHUNK_LENGTH) -> list[str]:
    """Keep paragraphs together when possible and bound oversized paragraphs."""
    chunks = []
    pending = ""
    for paragraph in re.split(r"\n[ \t\r]*\n", markdown.strip()):
        paragraph = paragraph.strip()
        if not paragraph:
            continue
        if pending and len(pending) + 2 + len(paragraph) > chunk_size:
            chunks.append(pending)
            pending = ""
        start = 0
        while len(paragraph) - start > chunk_size:
            end = start + chunk_size
            cut = max(paragraph.rfind(char, start, end + 1) for char in ("\n", " ", "\t"))
            if cut - start < chunk_size // 2:
                cut = end
            chunks.append(paragraph[start:cut].rstrip())
            start = cut
            while start < len(paragraph) and paragraph[start].isspace():
                start += 1
        remaining = paragraph[start:]
        if remaining:
            pending = f"{pending}\n\n{remaining}" if pending else remaining
    if pending:
        chunks.append(pending)
    return chunks


def chunk_key(model: str, dimension: int, chunk_size: int) -> str:
    signature = f"1\n{model}\n{dimension}"
    if chunk_size != CHUNK_LENGTH:
        signature += f"\n{chunk_size}"
    return sha256(signature.encode()).hexdigest()


def chunk_id(dataset_id: str, document_id: str, key: str, number: int) -> str:
    return sha256(f"{dataset_id}\n{document_id}\n{key}\n{number}".encode()).hexdigest()


class Milvus:
    """Persist document chunks and run scoped cosine search over their embeddings."""

    def __init__(self, settings: Settings):
        self.settings = settings
        self.embeddings = Embeddings(settings)
        self._client: MilvusClient | None = None
        self._client_lock = Lock()

    def datasets(self, requested: list[str]) -> list[str]:
        allowed = self.settings.dataset_ids
        if not allowed:
            raise ServiceError("请在「连接与配置」填写 Milvus 知识库 ID 或准备本机服务。", 503)
        selected = list(dict.fromkeys(requested)) if requested else allowed
        if not set(selected).issubset(allowed):
            raise ServiceError("请求包含未授权的知识库。", 403)
        return selected

    def check_ready(self) -> str:
        try:
            version = self.client.get_server_version(timeout=RPC_TIMEOUT)
            self.client.list_collections(timeout=RPC_TIMEOUT)
        except (MilvusException, RpcError) as exc:
            raise ServiceError(f"无法连接 Milvus（{self.settings.milvus_uri}）。", 503) from exc
        return f"Milvus {version} 已连接"

    def index_key(self, chunk_size: int) -> str:
        return chunk_key(self.embeddings.model, self.settings.embedding_dimension, chunk_size)

    def matches_index(self, doc: Document) -> bool:
        detail = doc.index_details
        return detail is None or (
            detail.collection == self.settings.milvus_collection
            and detail.embedding_model == self.settings.embedding_model
            and detail.embedding_dimension == self.settings.embedding_dimension
        )

    @property
    def client(self) -> MilvusClient:
        with self._client_lock:
            if self._client is None:
                self._client = MilvusClient(
                    uri=self.settings.milvus_uri,
                    token=self.settings.milvus_token.get_secret_value(),
                    timeout=RPC_TIMEOUT,
                )
            return self._client

    def close(self) -> None:
        with self._client_lock:
            if self._client is not None:
                self._client.close()
                self._client = None

    def run_example(self) -> MilvusExample:
        """Exercise the configured server with an isolated collection of known vectors."""
        collection = f"mpr_example_{uuid4().hex}"
        records = [
            MilvusExampleRecord(title="项目时间表", vector=[1, 0, 0]),
            MilvusExampleRecord(title="图片存储说明", vector=[0, 1, 0]),
            MilvusExampleRecord(title="检索功能说明", vector=[0, 0, 1]),
        ]
        query = [0.9, 0.1, 0.0]
        try:
            client = self.client
            try:
                client.create_collection(
                    collection,
                    dimension=len(query),
                    metric_type="COSINE",
                    consistency_level="Strong",
                    timeout=RPC_TIMEOUT,
                )
                rows = [
                    {"id": index, **record.model_dump()}
                    for index, record in enumerate(records, start=1)
                ]
                result = client.insert(collection, rows, timeout=RPC_TIMEOUT)
                if result.get("insert_count") != len(rows):
                    raise ServiceError("Milvus 未确认全部示例向量写入。", 503)
                results = client.search(
                    collection,
                    data=[query],
                    limit=len(records),
                    output_fields=["title"],
                    search_params={"metric_type": "COSINE"},
                    consistency_level="Strong",
                    timeout=RPC_TIMEOUT,
                )
                hits = results[0] if results else []
                if len(hits) != len(records) or hits[0]["id"] != 1:
                    raise ServiceError("Milvus 返回的示例结果与预期排序不符。", 503)
                return MilvusExample(
                    query_vector=query,
                    records=records,
                    hits=[
                        MilvusExampleHit(title=hit["entity"]["title"], score=hit["distance"])
                        for hit in hits
                    ],
                )
            finally:
                # Collection creation also creates an index and loads it, so clean up
                # even if creation fails after the collection itself was created.
                client.drop_collection(collection, timeout=RPC_TIMEOUT)
        except (MilvusException, RpcError) as exc:
            raise ServiceError(
                f"Milvus 示例失败（{self.settings.milvus_uri}）。"
                "请准备本机 Milvus，或检查已有服务的凭证和临时集合权限。",
                503,
            ) from exc

    def _collection(self, *, create: bool = False, content_bytes: int = 0) -> bool:
        name = self.settings.milvus_collection
        if not self.client.has_collection(name, timeout=RPC_TIMEOUT):
            if not create:
                return False
            schema = self.client.create_schema(auto_id=False, enable_dynamic_field=False)
            schema.add_field("id", DataType.VARCHAR, is_primary=True, max_length=64)
            schema.add_field("dataset_id", DataType.VARCHAR, max_length=128)
            schema.add_field("document_id", DataType.VARCHAR, max_length=36)
            schema.add_field("title", DataType.VARCHAR, max_length=1024)
            schema.add_field("content", DataType.VARCHAR, max_length=MAX_CHUNK_LENGTH * 4)
            schema.add_field("embedding_key", DataType.VARCHAR, max_length=64)
            schema.add_field("vector", DataType.FLOAT_VECTOR, dim=self.settings.embedding_dimension)
            self.client.create_collection(
                collection_name=name,
                schema=schema,
                consistency_level="Strong",
                timeout=RPC_TIMEOUT,
            )

        description = self.client.describe_collection(name, timeout=RPC_TIMEOUT)
        fields = {field["name"]: field for field in description["fields"]}
        dim = fields.get("vector", {}).get("params", {}).get("dim")
        required = {"id", "dataset_id", "document_id", "title", "content", "embedding_key"}
        if not required.issubset(fields) or str(dim) != str(self.settings.embedding_dimension):
            raise ServiceError("Milvus 集合结构或向量维度不匹配，请配置新的集合。", 503)
        capacity = int(fields["content"].get("params", {}).get("max_length", 0))
        if create and content_bytes > capacity:
            try:
                self.client.alter_collection_field(
                    collection_name=name,
                    field_name="content",
                    field_params={"max_length": MAX_CHUNK_LENGTH * 4},
                    timeout=RPC_TIMEOUT,
                )
            except (MilvusException, RpcError) as exc:
                raise ServiceError(
                    "Milvus 集合的文本字段扩容失败，请缩小分块或检查集合修改权限。", 503
                ) from exc
        # A retry can finish index or load setup if the previous request was interrupted.
        if create and not self.client.list_indexes(name, field_name="vector", timeout=RPC_TIMEOUT):
            index = self.client.prepare_index_params()
            index.add_index(field_name="vector", index_type="AUTOINDEX", metric_type="COSINE")
            self.client.create_index(name, index, timeout=RPC_TIMEOUT)
        if self.client.get_load_state(name, timeout=RPC_TIMEOUT)["state"] != LoadState.Loaded:
            self.client.load_collection(name, timeout=RPC_TIMEOUT)
        return True

    def index(self, doc: Document, dataset_id: str) -> int:
        chunks = split_markdown(doc.markdown, doc.index_chunk_size)
        if not chunks:
            raise ServiceError("文档没有可索引的 Markdown 内容。", 409)
        key = self.index_key(doc.index_chunk_size)
        try:
            self._collection(create=True, content_bytes=max(len(text.encode()) for text in chunks))
            rows = iter(enumerate(chunks))
            while batch := list(islice(rows, EMBEDDING_BATCH_SIZE)):
                vectors = self.embeddings.embed([content for _, content in batch])
                data = [
                    {
                        "id": chunk_id(dataset_id, doc.document_id, key, number),
                        "document_id": doc.document_id,
                        "dataset_id": dataset_id,
                        "title": doc.filename,
                        "content": content,
                        "embedding_key": key,
                        "vector": vector,
                    }
                    for (number, content), vector in zip(batch, vectors, strict=True)
                ]
                result = self.client.upsert(
                    self.settings.milvus_collection, data, timeout=RPC_TIMEOUT
                )
                if result.get("upsert_count") != len(data):
                    raise ServiceError("Milvus 未确认全部向量写入，请重试索引。", 503)
        except (MilvusException, RpcError) as exc:
            raise ServiceError("Milvus 索引写入失败，请检查服务与连接配置。", 503) from exc
        return len(chunks)

    def is_indexed(self, doc: Document) -> bool:
        if not self.matches_index(doc):
            return False
        detail = doc.index_details
        size = detail.chunk_size if detail else doc.index_chunk_size
        expected = detail.chunk_count if detail else len(split_markdown(doc.markdown, size))
        if not expected:
            return False
        try:
            if not self._collection():
                return False
            counts = self.client.query(
                collection_name=self.settings.milvus_collection,
                filter=(
                    "dataset_id == {dataset} and document_id == {document} "
                    "and embedding_key == {embedding_key}"
                ),
                filter_params={
                    "dataset": doc.dataset_id,
                    "document": doc.document_id,
                    "embedding_key": self.index_key(size),
                },
                output_fields=["count(*)"],
                consistency_level="Strong",
                timeout=RPC_TIMEOUT,
            )
        except (MilvusException, RpcError) as exc:
            raise ServiceError("Milvus 索引状态读取失败，请检查服务与连接配置。", 503) from exc
        return bool(counts) and counts[0].get("count(*)") == expected

    def delete(self, doc: Document, collection: str):
        try:
            if not self.client.has_collection(collection, timeout=RPC_TIMEOUT):
                return
            if (
                self.client.get_load_state(collection, timeout=RPC_TIMEOUT)["state"]
                != LoadState.Loaded
            ):
                self.client.load_collection(collection, timeout=RPC_TIMEOUT)
            self.client.delete(
                collection_name=collection,
                filter="dataset_id == {dataset} and document_id == {document}",
                filter_params={"dataset": doc.dataset_id, "document": doc.document_id},
                timeout=RPC_TIMEOUT,
            )
        except (MilvusException, RpcError) as exc:
            raise ServiceError("Milvus 向量删除失败，请检查服务连接与集合权限。", 503) from exc

    def retrieve(
        self, request: ContextRequest, datasets: list[str], documents: list[Document]
    ) -> list[dict]:
        if not documents:
            return []
        variants: dict[str, list[str]] = {}
        for doc in documents:
            size = doc.index_details.chunk_size if doc.index_details else CHUNK_LENGTH
            variants.setdefault(self.index_key(size), []).append(doc.document_id)
        terms = []
        params: dict[str, str | list[str]] = {"datasets": datasets}
        for number, (key, ids) in enumerate(variants.items()):
            terms.append(f"(embedding_key == {{key{number}}} and document_id in {{ids{number}}})")
            params.update({f"key{number}": key, f"ids{number}": ids})
        scope = " or ".join(terms)
        try:
            if not self._collection():
                return []
            results = self.client.search(
                collection_name=self.settings.milvus_collection,
                data=self.embeddings.embed([request.query]),
                anns_field="vector",
                search_params={"metric_type": "COSINE"},
                filter=f"dataset_id in {{datasets}} and ({scope})",
                filter_params=params,
                limit=request.top_k,
                output_fields=["document_id", "dataset_id", "title", "content", "embedding_key"],
                consistency_level="Strong",
                timeout=RPC_TIMEOUT,
            )
        except (MilvusException, RpcError) as exc:
            raise ServiceError("Milvus 检索失败，请检查服务与连接配置。", 503) from exc
        hits = results[0] if results else []
        return [{**hit["entity"], "id": hit["id"], "similarity": hit["distance"]} for hit in hits]
