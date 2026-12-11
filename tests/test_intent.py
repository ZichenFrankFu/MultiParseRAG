from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from multiparserag.intent import resolve_intent
from multiparserag.main import create_app
from multiparserag.models import ContextRequest, Document


@pytest.mark.parametrize(
    ("query", "intent", "retrieval_query"),
    [
        ("请总结一下：季度报告的风险", "summarize", "季度报告的风险"),
        ("Give me an overview of .NET release changes.", "summarize", ".NET release changes."),
        ("比较方案 A 和方案 B", "compare", "方案 A 和方案 B"),
        ("A 与 B 的区别是什么？", "compare", "A 与 B 的区别是什么？"),
        ("请问，如何创建备份？", "how_to", "请问，如何创建备份？"),
        ("How can I recover my account?", "how_to", "How can I recover my account?"),
        ("比较高的成本项有哪些？", "lookup", "比较高的成本项有哪些？"),
        ("文档的截止日期是何时？", "lookup", "文档的截止日期是何时？"),
        ("请总结一下！", "summarize", "请总结一下！"),
        ("  Hi  there!  ", "small_talk", None),
        ("谢谢！", "small_talk", None),
        ("您好，文档有几章？", "lookup", "您好，文档有几章？"),
    ],
)
def test_intent_is_inferred_from_query(query, intent, retrieval_query):
    assert resolve_intent(ContextRequest(query=query)) == (intent, retrieval_query)


def test_context_rewrites_only_the_query_for_retrieval(settings, monkeypatch):
    app = create_app(settings)
    body = {
        "query": "请对比：方案 A 与方案 B",
        "dataset_ids": ["kb-1"],
        "document_ids": ["doc-key"],
        "top_k": 3,
        "similarity_threshold": 0.4,
        "max_context_chars": 550,
    }

    def retrieve(request):
        assert request == ContextRequest(**{**body, "query": "方案 A 与方案 B"})
        return request.dataset_ids, []

    monkeypatch.setattr(app.state.pipeline, "retrieve", retrieve)
    with TestClient(app) as client:
        response = client.post("/api/v1/context", json=body)

    assert response.status_code == 200
    result = response.json()
    assert result["query"] == body["query"]
    assert result["intent"] == "compare"
    assert result["retrieval_query"] == "方案 A 与方案 B"
    assert result["missing_information"]


def test_small_talk_skips_retrieval_and_keeps_dataset_permissions(settings, monkeypatch):
    settings = settings.model_copy(update={"milvus_dataset_ids": "kb-1", "embedding_model": ""})
    app = create_app(settings)

    def retrieve(_request):
        pytest.fail("Small talk must bypass retrieval")

    monkeypatch.setattr(app.state.pipeline, "retrieve", retrieve)
    with TestClient(app) as client:
        response = client.post("/api/v1/context", json={"query": "您好！"})
        allowed = client.post("/api/v1/context", json={"query": "您好！", "dataset_ids": ["kb-1"]})
        forbidden = client.post(
            "/api/v1/context", json={"query": "您好！", "dataset_ids": ["private"]}
        )

    assert response.status_code == 200
    result = response.json()
    assert result["intent"] == "small_talk"
    assert result["retrieval_query"] is None
    assert result["context_text"] == ""
    assert result["evidence"] == []
    assert result["missing_information"] == []
    assert allowed.status_code == 200
    assert allowed.json()["applied_filters"]["dataset_ids"] == ["kb-1"]
    assert forbidden.status_code == 403


def test_explicit_intent_overrides_classification_and_rejects_invalid_values(settings, monkeypatch):
    app = create_app(settings)

    def retrieve(request):
        assert request.query == "你好！"
        return [], []

    monkeypatch.setattr(app.state.pipeline, "retrieve", retrieve)
    with TestClient(app) as client:
        response = client.post("/api/v1/context", json={"query": "你好！", "intent": "lookup"})
        invalid = client.post("/api/v1/context", json={"query": "你好！", "intent": "anything"})

    assert response.status_code == 200
    assert response.json()["intent"] == "lookup"
    assert response.json()["retrieval_query"] == "你好！"
    assert invalid.status_code == 422


def test_intent_preview_works_without_retrieval_services(settings, monkeypatch):
    app = create_app(settings.model_copy(update={"milvus_dataset_ids": "", "embedding_model": ""}))

    def no_retrieval(_request):
        pytest.fail("Intent preview must only resolve the question")

    monkeypatch.setattr(app.state.pipeline, "retrieve", no_retrieval)
    with TestClient(app) as client:
        summary = client.post("/api/v1/intent", json={"query": "请总结一下：试点报告"})
        greeting = client.post("/api/v1/intent", json={"query": "你好！"})
        override = client.post("/api/v1/intent", json={"query": "你好！", "intent": "lookup"})
        invalid = client.post("/api/v1/intent", json={"query": " "})
    assert summary.json()["intent"] == "summarize"
    assert summary.json()["retrieval_query"] == "试点报告"
    assert summary.json()["retrieval_action"] == "rewrite"
    assert greeting.json()["retrieval_query"] is None
    assert greeting.json()["retrieval_action"] == "skip"
    assert override.json()["retrieval_query"] == "你好！"
    assert override.json()["retrieval_action"] == "keep"
    assert override.json()["mode"] == "manual"
    assert override.json()["rule_checks"] == []
    assert invalid.status_code == 422


def test_pytorch_paper_example_traces_the_query_used_for_retrieval(settings, monkeypatch):
    subject = "PyTorch 与 TensorFlow 在论文表 1 中的 ResNet-50 和 MobileNet 训练吞吐量。"
    query = f"请帮我对比一下：{subject}"
    app = create_app(settings)

    def retrieve(request):
        assert request.query == subject
        return request.dataset_ids, []

    monkeypatch.setattr(app.state.pipeline, "retrieve", retrieve)
    with TestClient(app) as client:
        preview = client.post("/api/v1/intent", json={"query": query}).json()
        context = client.post("/api/v1/context", json={"query": query}).json()

    assert preview == {
        "query": query,
        "intent": "compare",
        "retrieval_query": subject,
        "mode": "auto",
        "normalized_query": f"对比一下：{subject}",
        "removed_prefix": "请帮我",
        "rule_checks": [
            {"intent": "small_talk", "match": None},
            {"intent": "summarize", "match": None},
            {"intent": "compare", "match": "对比一下"},
        ],
        "retrieval_action": "rewrite",
        "removed_instruction": "对比一下：",
    }
    assert context["intent"] == preview["intent"]
    assert context["retrieval_query"] == preview["retrieval_query"]
    assert context["intent_trace"] == preview


def test_document_query_injects_only_paper_evidence_and_is_saved(settings, monkeypatch):
    app = create_app(settings)
    document_id = str(uuid4())
    query = "请帮我对比一下：PyTorch 与 TensorFlow 的 ResNet-50 吞吐量。"
    doc = Document(
        document_id=document_id,
        filename="pytorch_neurips19.pdf",
        source_sha256="example",
        status="ready",
        index_provider="milvus",
        index_status="indexed",
        dataset_id="kb-1",
    )
    app.state.repository.save(doc)
    evidence = "Table 1: PyTorch 212 ± 2, TensorFlow 200 ± 1 images/s"

    def retrieve(request, datasets, documents):
        assert request.query == "PyTorch 与 TensorFlow 的 ResNet-50 吞吐量。"
        assert documents == [document_id]
        return [
            {
                "id": "test-table",
                "dataset_id": datasets[0],
                "document_id": document_id,
                "content": evidence,
                "similarity": 0.9,
            }
        ]

    monkeypatch.setattr(app.state.pipeline.vectors, "retrieve", retrieve)
    with TestClient(app) as client:
        response = client.post(f"/api/v1/documents/{document_id}/query", json={"query": query})
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert result["intent_trace"]["removed_prefix"] == "请帮我"
    assert result["applied_filters"]["document_ids"] == [document_id]
    assert result["context_text"] in result["augmented_prompt"]
    assert query in result["augmented_prompt"]
    assert "[E1]" in result["augmented_prompt"]
    assert evidence in result["augmented_prompt"]
    app = create_app(settings)
    with TestClient(app) as client:
        doc = client.get(f"/api/v1/documents/{document_id}").json()
    assert doc["last_query"] == response.json()
