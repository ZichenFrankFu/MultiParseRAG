from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from multiparserag.adapters.milvus import split_markdown
from multiparserag.main import create_app
from multiparserag.models import Asset, ContextRequest, Document, ServiceError
from multiparserag.pipeline import Pipeline
from multiparserag.repository import Repository


def test_citations_budget_asset_mapping_and_filter(settings):
    repo = Repository(settings.data_dir)
    document_id = str(uuid4())
    asset = Asset(
        asset_id="asset",
        original_path="images/a.png",
        object_key="doc/a.png",
        url="https://assets.example/a.png",
        media_type="image/png",
        sha256="abc",
        size_bytes=12,
    )
    repo.save(
        Document(
            document_id=document_id,
            filename="original.pdf",
            source_sha256="abc",
            status="ready",
            ragflow_document_id="remote",
            dataset_id="kb-1",
            assets=[asset],
            index_provider="milvus",
            index_status="indexed",
        )
    )
    pipeline = Pipeline(settings, repo)
    chunk = {
        "id": "chunk1",
        "document_id": document_id,
        "dataset_id": "kb-1",
        "similarity": 0.8,
        "title": "original.pdf",
        "content": f"fact ![figure]({asset.url}) " + "x" * 1000,
    }

    def retrieve(req, datasets, documents):
        assert datasets == ["kb-1"]
        assert [doc.document_id for doc in documents] == [document_id]
        return [
            {**chunk, "id": "outside", "dataset_id": "private"},
            {**chunk, "id": "weak", "similarity": 0.1},
            chunk,
            chunk,
        ]

    pipeline.vectors.retrieve = retrieve
    result = pipeline.context(
        ContextRequest(query="fact", document_ids=["remote"], max_context_chars=500)
    )
    assert len(result.context_text) == 500
    assert result.truncated
    assert len(result.evidence) == 1
    assert result.evidence[0].citation_id == "E1"
    assert result.evidence[0].local_document_id == document_id
    assert result.evidence[0].asset_ids == ["asset"]
    assert result.assets[0].url == asset.url
    assert result.context_text.startswith("[E1] original.pdf\n")


def test_empty_result_is_explicit(settings):
    pipeline = Pipeline(settings, Repository(settings.data_dir))
    result = pipeline.context(ContextRequest(query="missing"))
    assert result.context_text == ""
    assert result.evidence == []
    assert result.missing_information


def test_legacy_document_can_be_reindexed_and_failed_index_can_retry(settings, monkeypatch):
    repo = Repository(settings.data_dir)
    document_id = str(uuid4())
    repo.save(
        Document(
            document_id=document_id,
            filename="source.pdf",
            source_sha256="abc",
            status="ready",
            markdown="fact",
            index_status="indexed",
            dataset_id="legacy-dataset",
            ragflow_document_id="remote-id",
        )
    )
    pipeline = Pipeline(settings, repo)
    repo.recover()
    assert repo.get(document_id).index_status == "not_indexed"
    attempts = []

    def put(document, dataset_id):
        attempts.append((document.document_id, dataset_id))
        if len(attempts) == 1:
            raise ServiceError("vector store unavailable")
        return 1

    monkeypatch.setattr(pipeline.vectors, "index", put)
    with pytest.raises(ServiceError, match="unavailable"):
        pipeline.index(document_id, "kb-1")
    failed = repo.get(document_id)
    assert failed.index_status == "failed"
    assert failed.index_error == "vector store unavailable"
    assert failed.ragflow_document_id == "remote-id"

    monkeypatch.setattr(pipeline.vectors, "is_indexed", lambda doc: True)
    indexed = pipeline.index(document_id, "kb-1")
    assert indexed.index_provider == "milvus"
    assert indexed.index_status == "indexed"
    assert indexed.dataset_id == "kb-1"
    assert pipeline.index(document_id, "kb-1").index_status == "indexed"
    assert attempts == [(document_id, "kb-1"), (document_id, "kb-1")]
    assert pipeline.refresh_index(document_id).index_status == "indexed"


def test_refresh_allows_missing_index_to_be_rebuilt(settings, monkeypatch):
    repo = Repository(settings.data_dir)
    document_id = str(uuid4())
    repo.save(
        Document(
            document_id=document_id,
            filename="source.pdf",
            source_sha256="abc",
            status="ready",
            markdown="fact",
            dataset_id="kb-1",
            index_provider="milvus",
            index_status="indexed",
        )
    )
    pipeline = Pipeline(settings, repo)
    monkeypatch.setattr(pipeline.vectors, "is_indexed", lambda doc: False)
    refreshed = pipeline.refresh_index(document_id)
    assert refreshed.index_status == "failed"
    assert refreshed.index_error
    monkeypatch.setattr(pipeline.vectors, "index", lambda doc, dataset_id: 1)
    assert pipeline.index(document_id, "kb-1").index_status == "indexed"


def test_partial_index_is_not_searched_after_restart(settings, monkeypatch):
    repo = Repository(settings.data_dir)
    document_id = str(uuid4())
    repo.save(
        Document(
            document_id=document_id,
            filename="source.pdf",
            source_sha256="abc",
            status="ready",
            markdown="fact",
            dataset_id="kb-1",
            index_provider="milvus",
            index_status="indexing",
        )
    )
    repo.recover()
    assert repo.get(document_id).index_status == "failed"
    pipeline = Pipeline(settings, repo)

    def retrieve(req, datasets, document_ids):
        assert document_ids == []
        return []

    monkeypatch.setattr(pipeline.vectors, "retrieve", retrieve)
    assert not pipeline.context(ContextRequest(query="fact")).evidence


def test_index_rebuild_preserves_active_chunks_until_success_and_pages_output(
    settings, monkeypatch
):
    app = create_app(settings)
    pipeline = app.state.pipeline
    doc = Document(
        document_id=str(uuid4()),
        filename="source.pdf",
        source_sha256="abc",
        status="ready",
        markdown="PyTorch " + "证据" * 750,
    )
    app.state.repository.save(doc)
    writes = []

    def write(candidate, dataset_id):
        writes.append(candidate.index_chunk_size)
        if len(writes) == 2:
            current = app.state.repository.get(doc.document_id)
            assert current.index_details.chunk_size == 1200
            raise ServiceError("vector store unavailable", 503)
        return len(split_markdown(candidate.markdown, candidate.index_chunk_size))

    monkeypatch.setattr(pipeline.vectors, "index", write)
    with TestClient(app) as client:
        route = f"/api/v1/documents/{doc.document_id}/index"
        assert client.get(route + "/chunks").status_code == 409
        assert client.post(route, json={"dataset_id": "kb-1", "chunk_size": 100}).status_code == 422
        assert client.post(route, json={"dataset_id": "kb-1"}).status_code == 200
        original = client.get(route + "/chunks").json()
        assert original["chunk_size"] == 1200
        assert client.post(route, json={"dataset_id": "kb-1", "chunk_size": 300}).status_code == 503
        [task] = client.get("/api/v1/tasks").json()["items"]
        assert (task["index_status"], task["index_chunk_size"], task["indexed_chunk_size"]) == (
            "indexed",
            300,
            1200,
        )
        assert client.get(route + "/chunks").json() == original
        rebuilt = client.post(route, json={"dataset_id": "kb-1"})
        assert rebuilt.status_code == 200
        output = client.get(route + "/chunks", params={"offset": 1, "limit": 2}).json()
        assert output["chunk_size"] == 300 and output["chunk_count"] > original["chunk_count"]
        assert [item["number"] for item in output["chunks"]] == [2, 3]
        expected = split_markdown(doc.markdown, 300)
        assert [item["content"] for item in output["chunks"]] == expected[1:3]
        assert {item["chunk_id"] for item in output["chunks"]}.isdisjoint(
            item["chunk_id"] for item in original["chunks"]
        )
    assert writes == [1200, 300, 300]


def test_interrupted_rebuild_keeps_the_committed_index(settings):
    repo = Repository(settings.data_dir)
    pipeline = Pipeline(settings, repo)
    doc = Document(
        document_id=str(uuid4()),
        filename="source.pdf",
        source_sha256="abc",
        status="ready",
        markdown="fact",
        index_provider="milvus",
        dataset_id="kb-1",
        index_status="indexing",
        index_details=pipeline._index_details(600, 1),
        index_chunk_size=1000,
    )
    repo.save(doc)
    repo.recover()
    recovered = repo.get(doc.document_id)
    assert recovered.index_status == "indexed"
    assert recovered.index_details.chunk_size == 600
    assert recovered.index_chunk_size == 1000
