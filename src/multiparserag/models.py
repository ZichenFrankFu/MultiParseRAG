from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator


def now() -> str:
    return datetime.now(UTC).isoformat()


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Asset(StrictModel):
    asset_id: str
    original_path: str
    object_key: str
    url: str
    media_type: str
    sha256: str
    size_bytes: int
    kind: Literal["image", "table"] = "image"
    page_number: int | None = None


CHUNK_LENGTH = 1200
MAX_CHUNK_LENGTH = 4000
ChunkSize = Annotated[int, Field(ge=200, le=MAX_CHUNK_LENGTH, description="每个片段的最大字符数。")]


class IndexRequest(StrictModel):
    dataset_id: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")
    chunk_size: ChunkSize | None = None


UserIntent = Literal["lookup", "summarize", "compare", "how_to", "small_talk"]


class IntentRequest(StrictModel):
    query: str = Field(min_length=1, max_length=4000)
    intent: UserIntent | Literal["auto"] = Field(
        "auto", description="自动识别用户意图，或指定本次请求的意图。"
    )

    @field_validator("query")
    @classmethod
    def query_not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("query must not be blank")
        return value.strip()


class IntentResponse(StrictModel):
    query: str
    intent: UserIntent = Field(description="本次请求采用的用户意图。")
    retrieval_query: str | None = Field(description="向量检索使用的查询。跳过检索时为 null。")


class IntentRuleCheck(StrictModel):
    intent: UserIntent
    match: str | None = Field(description="规则命中的文本。未命中时为 null。")


class IntentTrace(IntentResponse):
    mode: Literal["auto", "manual"]
    normalized_query: str
    removed_prefix: str | None
    rule_checks: list[IntentRuleCheck]
    retrieval_action: Literal["keep", "rewrite", "skip"]
    removed_instruction: str | None
    analysis_source: Literal["rules", "manual", "model"] = "rules"
    model_provider: Literal["openai", "deepseek"] | None = None
    model_name: str | None = None
    fallback_reason: str | None = None


class RetrievalRequest(IntentRequest):
    top_k: int = Field(5, ge=1, le=20)
    similarity_threshold: float = Field(0.2, ge=0, le=1)
    max_context_chars: int = Field(12000, ge=500, le=40000)


class ContextRequest(RetrievalRequest):
    dataset_ids: list[str] = Field(default_factory=list, max_length=20)
    document_ids: list[str] = Field(default_factory=list, max_length=100)


class Evidence(StrictModel):
    citation_id: str
    chunk_id: str
    document_id: str
    local_document_id: str | None = None
    dataset_id: str
    title: str
    content: str
    score: float
    chunk_size: ChunkSize | None = None
    positions: list[Any] = Field(default_factory=list)
    asset_ids: list[str] = Field(default_factory=list)


class ContextResponse(IntentResponse):
    schema_version: str = "1.0"
    intent_trace: IntentTrace
    context_text: str
    augmented_prompt: str
    evidence: list[Evidence]
    assets: list[Asset]
    applied_filters: dict[str, Any]
    missing_information: list[str]
    truncated: bool = False
    provider: str = "milvus"


class CompletedQuery(StrictModel):
    finished_at: str = Field(default_factory=now)
    result: ContextResponse


class MarkdownObject(StrictModel):
    bucket: str
    object_key: str
    endpoint: str


class PublishedLink(StrictModel):
    url: str
    expires_in: int


class IndexDetails(StrictModel):
    collection: str
    chunk_count: int
    embedding_model: str
    embedding_dimension: int
    chunk_size: ChunkSize = CHUNK_LENGTH


class IndexedChunk(StrictModel):
    chunk_id: str
    number: int
    content: str


class IndexOutput(StrictModel):
    chunk_size: ChunkSize
    chunk_count: int
    offset: int
    chunks: list[IndexedChunk]


class StorageLocation(StrictModel):
    endpoint: str
    secure: bool
    image_bucket: str = ""
    markdown_bucket: str = ""


class VectorLocation(StrictModel):
    uri: str
    collection: str


TaskStatus = Literal["queued", "parsing", "publishing", "ready", "failed", "deleting"]
IndexStatus = Literal["not_indexed", "uploading", "indexing", "indexed", "failed", "unknown"]


class DocumentClassification(StrictModel):
    department: str = Field("", max_length=80)
    document_type: str = Field("", max_length=80)


class DocumentTask(StrictModel):
    document_id: str
    filename: str
    title: str
    department: str
    document_type: str
    created_at: str
    updated_at: str
    status: TaskStatus
    index_status: IndexStatus
    parsed: bool
    delete_error: str | None = None
    dataset_id: str | None = None
    index_chunk_size: ChunkSize = CHUNK_LENGTH
    indexed_chunk_size: ChunkSize | None = None
    chunk_count: int | None = None
    last_query_at: str | None = None


class Document(StrictModel):
    schema_version: str = "1.0"
    document_id: str
    filename: str
    source_sha256: str
    source_size_bytes: int | None = None
    source_media_type: str = "application/pdf"
    metadata: dict[str, Any] = Field(default_factory=dict)
    created_at: str = Field(default_factory=now)
    updated_at: str = Field(default_factory=now)
    status: TaskStatus = "queued"
    parser: dict[str, str] = Field(default_factory=dict)
    markdown: str = ""
    markdown_url: str | None = None
    markdown_object: MarkdownObject | None = None
    storage_backend: Literal["minio", "local"] | None = None
    storage_locations: list[StorageLocation] = Field(default_factory=list)
    assets: list[Asset] = Field(default_factory=list)
    error: str | None = None
    index_status: IndexStatus = "not_indexed"
    index_provider: Literal["milvus"] | None = None
    dataset_id: str | None = None
    # Persisted RAGFlow IDs remain aliases for document filters after reindexing.
    ragflow_document_id: str | None = None
    index_error: str | None = None
    index_details: IndexDetails | None = None
    index_chunk_size: ChunkSize = CHUNK_LENGTH
    vector_locations: list[VectorLocation] = Field(default_factory=list)
    delete_error: str | None = None
    last_query: CompletedQuery | None = None


class MinerUExample(StrictModel):
    mode: Literal["http", "cli"]
    tier: str
    markdown: str


class MilvusExampleRecord(StrictModel):
    title: str
    vector: list[float]


class MilvusExampleHit(StrictModel):
    title: str
    score: float = Field(allow_inf_nan=False)


class MilvusExample(StrictModel):
    query_vector: list[float]
    records: list[MilvusExampleRecord]
    hits: list[MilvusExampleHit]


class EmbeddingExample(StrictModel):
    text: str
    model: str
    dimension: int
    vector_preview: list[float]


class ServiceError(Exception):
    def __init__(self, message: str, status_code: int = 502):
        self.message = message
        self.status_code = status_code
        self.intent_trace: IntentTrace | None = None
        super().__init__(message)
