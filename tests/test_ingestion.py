import time
from hashlib import sha256
from threading import Event
from unittest.mock import Mock
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from multiparserag.adapters.mineru import unpack_result
from multiparserag.main import create_app
from multiparserag.models import Document, ServiceError, StorageLocation, VectorLocation
from multiparserag.repository import Repository


def wait_document(client, document_id):
    for _ in range(100):
        doc = client.get(f"/api/v1/documents/{document_id}").json()
        if doc["status"] in {"ready", "failed"}:
            return doc
        time.sleep(0.02)
    pytest.fail("worker did not complete")


def test_workbench_loads_assets_from_the_current_version(settings):
    with TestClient(create_app(settings)) as client:
        page = client.get("/")
        assert page.headers["cache-control"] == "no-cache"
        for asset in ("app.js", "style.css"):
            url = f"/static/{asset}"
            content = client.get(url).content
            version = sha256(content).hexdigest()[:12]
            assert f'{url}?v={version}"' in page.text
            assert client.get(f"{url}?v={version}").content == content


def test_pdf_to_markdown_and_public_image(settings, mineru_zip):
    app = create_app(settings)

    def parse(source, work, request_id):
        assert source.read_bytes().startswith(b"%PDF-")
        archive = work / "mineru.zip"
        archive.write_bytes(mineru_zip)
        return unpack_result(archive, work / "raw")

    app.state.pipeline.parser.parse = parse
    with TestClient(app) as client:
        assert client.get("/").status_code == 200
        response = client.post(
            "/api/v1/documents",
            files={"file": ("中文.PDF", b"%PDF-test")},
            data={"metadata": '{"project":"arbitrary-business"}'},
        )
        assert response.status_code == 202
        doc = wait_document(client, response.json()["document_id"])
        assert doc["status"] == "ready"
        assert doc["metadata"]["project"] == "arbitrary-business"
        assert len(doc["assets"]) == 1
        image_url = doc["assets"][0]["url"]
        assert image_url in doc["markdown"]
        image = client.get(image_url)
        assert image.status_code == 200
        assert image.headers["content-type"] == "image/png"
        assert client.get(doc["markdown_url"]).text == doc["markdown"]
        path = f"/api/v1/documents/{doc['document_id']}"
        assert client.get(path + "/source").content == b"%PDF-test"
        assert doc["source_size_bytes"] == len(b"%PDF-test")
        raw = client.get(path + "/parser-markdown")
        assert raw.headers["content-type"].startswith("text/plain")
        assert "images/chart.png" in raw.text and image_url not in raw.text
        assert client.get(path + "/parser-archive").content == mineru_zip
        assert (
            client.get("/data/documents/" + doc["document_id"] + "/source.pdf").status_code == 404
        )
        assert client.get("/assets/../catalog.sqlite3").status_code == 404
        assert client.post(f"/api/v1/documents/{doc['document_id']}/retry").status_code == 409
    assert Repository(settings.data_dir).get(doc["document_id"]).status == "ready"
    assert (settings.data_dir / "documents" / doc["document_id"] / "manifest.json").exists()


@pytest.mark.parametrize(
    "name,body,metadata,status",
    [
        ("a.txt", b"%PDF-x", "{}", 415),
        ("a.pdf", b"bad", "{}", 415),
        ("a.pdf", b"", "{}", 415),
        ("a.pdf", b"%PDF-x", "[]", 422),
        ("a.pdf", b"%PDF-x", "bad-json", 422),
        ("a.pdf", b"%PDF-" + b"x" * 1024 * 1024, "{}", 413),
    ],
)
def test_reject_invalid_uploads(settings, name, body, metadata, status):
    settings.max_upload_mb = 1
    with TestClient(create_app(settings)) as client:
        response = client.post(
            "/api/v1/documents", files={"file": (name, body)}, data={"metadata": metadata}
        )
        assert response.status_code == status
        assert client.get("/api/v1/documents").json()["items"] == []


def test_failure_retry(settings, mineru_zip):
    app = create_app(settings)
    calls = []

    def parse(source, work, request_id):
        calls.append(request_id)
        if len(calls) == 1:
            raise ServiceError("simulated outage")
        archive = work / "mineru.zip"
        archive.write_bytes(mineru_zip)
        return unpack_result(archive, work / "raw")

    app.state.pipeline.parser.parse = parse
    with TestClient(app) as client:
        response = client.post("/api/v1/documents", files={"file": ("a.pdf", b"%PDF-test")})
        document_id = response.json()["document_id"]
        assert wait_document(client, document_id)["status"] == "failed"
        assert client.post(f"/api/v1/documents/{document_id}/retry").status_code == 200
        assert wait_document(client, document_id)["status"] == "ready"
        assert calls == [document_id, document_id]


def test_restart_recovery_and_auth(settings):
    settings.api_key = "private-key"
    # SecretStr coercion through validation, as settings are normally loaded from environment.
    settings = type(settings).model_validate(settings.model_dump())
    repo = Repository(settings.data_dir)
    doc = Document(
        document_id=str(uuid4()),
        filename="x.pdf",
        source_sha256="abc",
        status="parsing",
        index_status="uploading",
    )
    repo.save(doc)
    with TestClient(create_app(settings)) as client:
        assert client.get("/healthz").status_code == 200
        assert client.get("/api/v1/documents").status_code == 401
        response = client.get("/api/v1/documents", headers={"X-API-Key": "private-key"})
        assert response.json()["items"][0]["status"] == "failed"
        assert response.json()["items"][0]["index_status"] == "not_indexed"
        status = client.get("/api/v1/status", headers={"X-API-Key": "private-key"})
        assert "private-key" not in status.text


def test_schema_strict_and_unconfigured(settings):
    settings.milvus_dataset_ids = ""
    with TestClient(create_app(settings)) as client:
        assert client.post("/api/v1/context", json={"query": "what is a fact?"}).status_code == 503
        assert client.post("/api/v1/context", json={"query": " "}).status_code == 422
        assert (
            client.post("/api/v1/context", json={"query": "hello", "unknown": True}).status_code
            == 422
        )
        assert (
            client.post("/api/v1/context", json={"query": "hello", "top_k": 0}).status_code == 422
        )
        assert client.get("/openapi.json").json()["info"]["version"] == "0.0.1"


def test_classified_task_progress_metadata_and_removal(settings, mineru_zip):
    app = create_app(settings)
    parsing, release = Event(), Event()

    def parse(_source, work, _request_id):
        parsing.set()
        assert release.wait(timeout=5)
        archive = work / "mineru.zip"
        archive.write_bytes(mineru_zip)
        return unpack_result(archive, work / "raw")

    app.state.pipeline.parser.parse = parse
    with TestClient(app) as client:
        try:
            response = client.post(
                "/api/v1/documents",
                files={"file": ("paper.pdf", b"%PDF-example")},
                data={
                    "department": " paper ",
                    "document_type": "AI",
                    "title": "PyTorch",
                    "author": "Authors",
                    "tags": "tensor,benchmark，tensor",
                    "metadata_key": ["doi", "subject"],
                    "metadata_value": ["10/example", "training"],
                },
            )
            assert response.status_code == 202, response.text
            doc = response.json()
            path = f"/api/v1/documents/{doc['document_id']}"
            assert parsing.wait(timeout=5)
            entry = client.get("/api/v1/tasks").json()["items"][0]
            assert (entry["department"], entry["document_type"], entry["status"]) == (
                "paper",
                "AI",
                "parsing",
            )
            assert "markdown" not in entry
            assert doc["metadata"] == {
                "department": "paper",
                "type": "AI",
                "title": "PyTorch",
                "author": "Authors",
                "tags": ["tensor", "benchmark"],
                "doi": "10/example",
                "subject": "training",
            }
            assert client.delete(path).status_code == 409
            queued = client.post(
                "/api/v1/documents", files={"file": ("queued.pdf", b"%PDF-test")}
            ).json()
            assert client.delete(f"/api/v1/documents/{queued['document_id']}").status_code == 204
        finally:
            release.set()
        finished = wait_document(client, doc["document_id"])
        assert finished["status"] == "ready"
        update = client.patch(
            path + "/classification", json={"department": "research", "document_type": "AI"}
        )
        assert update.status_code == 200
        assert update.json()["metadata"] == {**doc["metadata"], "department": "research"}
        [entry] = client.get("/api/v1/tasks").json()["items"]
        assert entry["parsed"] and entry["department"] == "research"
        assert client.delete(path).status_code == 204
        assert client.get(path).status_code == 404
        assert client.get(finished["assets"][0]["url"]).status_code == 404
        assert client.get("/api/v1/tasks").json() == {"items": []}
        assert not app.state.pipeline.directory(doc["document_id"]).exists()


def test_deletion_resumes_after_remote_failure(settings):
    app = create_app(settings)
    doc = Document(
        document_id=str(uuid4()),
        filename="paper.pdf",
        source_sha256="abc",
        status="ready",
        dataset_id="kb-1",
        index_status="indexed",
        index_provider="milvus",
        storage_locations=[
            StorageLocation(endpoint="localhost:19000", secure=False, image_bucket="assets")
        ],
        vector_locations=[
            VectorLocation(uri=settings.milvus_uri, collection="original_collection")
        ],
    )
    app.state.repository.save(doc)
    vector_delete = Mock()
    storage_delete = Mock(side_effect=[ServiceError("MinIO unavailable", 503), None])
    app.state.pipeline.vectors.delete = vector_delete
    app.state.pipeline.storage.delete = storage_delete
    with TestClient(app) as client:
        path = f"/api/v1/documents/{doc.document_id}"
        assert client.delete(path).status_code == 503
        pending = client.get(path).json()
        assert pending["status"] == "deleting"
        assert pending["vector_locations"] == []
        assert pending["delete_error"] == "MinIO unavailable"
        assert client.delete(path).status_code == 204
        assert vector_delete.call_count == 1
        assert vector_delete.call_args.args[1] == "original_collection"
        assert storage_delete.call_count == 2
