from functools import partial
from hashlib import sha256
from pathlib import Path
from threading import current_thread
from unittest.mock import Mock

import httpx
from fastapi.testclient import TestClient
from pydantic import SecretStr
from pymilvus.exceptions import MilvusException

from multiparserag.adapters import storage
from multiparserag.intent import analyze_intent
from multiparserag.main import create_app
from multiparserag.models import IntentRequest


def test_completed_demo_is_packaged_and_independent_of_the_document_catalog(settings):
    settings.api_key = SecretStr("workbench-key")
    with TestClient(create_app(settings)) as client:
        prefix = "/static/examples/"
        response = client.get(f"{prefix}completed-demo.json")
        assert response.status_code == 200
        example = response.json()
        pdf = client.get(f"{prefix}{example['pdf']}")
        assert pdf.content.startswith(b"%PDF-")
        assert "ResNet-50" in example["mineru"]["markdown"]
        assert "MobileNet" in example["mineru"]["markdown"]
        published = example["minio"]
        image = client.get(f"{prefix}{published['image']}")
        assert image.headers["content-type"] == "image/png"
        assert published["object_key"].endswith(f"{sha256(image.content).hexdigest()}.png")
        assert published["read_status"] == 200
        trace = analyze_intent(IntentRequest(query=example["intent"]["query"]))
        assert example["intent"] == trace.model_dump()
        assert client.get("/api/v1/documents", headers={"X-API-Key": "workbench-key"}).json() == {
            "items": []
        }


def test_examples_require_app_key(settings):
    settings.api_key = SecretStr("workbench-key")
    with TestClient(create_app(settings)) as client:
        for path in ("examples/mineru", "examples/minio", "examples/milvus", "examples/embeddings"):
            assert client.post(f"/api/v1/{path}").status_code == 401
        assert client.post("/api/v1/intent", json={"query": "你好"}).status_code == 401


def test_mineru_example_uses_the_parser_worker_without_adding_a_document(
    settings, mineru_zip, monkeypatch
):
    app = create_app(settings)
    paths = []

    def parse_pdf(source, archive, _request_id):
        assert source.name == "sample-report.pdf"
        assert source.read_bytes().startswith(b"%PDF-")
        assert current_thread().name.startswith("parse")
        paths.append(archive)
        archive.write_bytes(mineru_zip)

    monkeypatch.setattr(app.state.pipeline.parser, "_http", parse_pdf)
    with TestClient(app) as client:
        assert client.get("/static/examples/sample-report.pdf").status_code == 200
        response = client.post("/api/v1/examples/mineru")
        assert response.status_code == 200
        assert "可引用的事实" in response.json()["markdown"]
        assert client.get("/api/v1/documents").json()["items"] == []
    assert paths and not paths[0].parent.exists()


def test_minio_example_uses_minio_when_documents_use_local_storage(settings, monkeypatch):
    app = create_app(settings)
    minio = Mock()
    monkeypatch.setattr(storage, "minio_client", lambda _config: minio)
    requests = []

    def public_head(request):
        requests.append(request)
        return httpx.Response(200)

    transport = httpx.MockTransport(public_head)
    monkeypatch.setattr(storage.httpx, "Client", partial(httpx.Client, transport=transport))
    with TestClient(app) as client:
        response = client.post("/api/v1/examples/minio")
        assert response.status_code == 200
        result = response.json()
        assert result["url"].startswith(settings.minio_public_base_url)
        assert result["media_type"] == "image/png"
        assert client.post("/api/v1/examples/minio").json()["object_key"] == result["object_key"]
    assert minio.fput_object.call_args.args[:2] == (settings.minio_bucket, result["object_key"])
    assert Path(minio.fput_object.call_args.args[2]).name == "sample-chart.png"
    assert all(
        request.method == "HEAD" and "authorization" not in request.headers for request in requests
    )
    assert not (settings.data_dir / "public" / result["object_key"]).exists()


def test_milvus_example_cleans_up_after_search_success_and_failure(settings, monkeypatch):
    app = create_app(settings)
    server = Mock()
    monkeypatch.setattr(app.state.pipeline.vectors, "_client", server)
    server.insert.return_value = {"insert_count": 3}
    server.search.side_effect = [
        [
            [
                {"id": 1, "entity": {"title": "项目时间表"}, "distance": 0.994},
                {"id": 2, "entity": {"title": "图片存储说明"}, "distance": 0.11},
                {"id": 3, "entity": {"title": "检索功能说明"}, "distance": 0.0},
            ]
        ],
        MilvusException(message="query failed"),
    ]
    with TestClient(app) as client:
        answer = client.post("/api/v1/examples/milvus")
        assert answer.status_code == 200
        assert answer.json()["hits"][0] == {"title": "项目时间表", "score": 0.994}
        assert client.post("/api/v1/examples/milvus").status_code == 503
    names = [call.args[0] for call in server.create_collection.call_args_list]
    assert len(set(names)) == 2 and settings.milvus_collection not in names
    assert [call.args[0] for call in server.drop_collection.call_args_list] == names
    assert server.search.call_args.kwargs["data"] == [[0.9, 0.1, 0.0]]
