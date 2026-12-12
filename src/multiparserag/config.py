import re
from pathlib import Path
from typing import Literal
from urllib.parse import urlparse

from pydantic import Field, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

IntentProvider = Literal["rules", "openai", "deepseek"]
ParseMethod = Literal["auto", "txt", "ocr"]
MinerULanguage = Literal[
    "ch",
    "ch_server",
    "ch_lite",
    "en",
    "korean",
    "japan",
    "chinese_cht",
    "ta",
    "te",
    "ka",
    "th",
    "el",
    "latin",
    "arabic",
    "east_slavic",
    "cyrillic",
    "devanagari",
]

MINERU_VERSION_PATTERN = r"^3\.1\.[0-9]+$"
MINIO_VERSION_PATTERN = r"^RELEASE\.[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}Z$"
MILVUS_VERSION_PATTERN = r"^v2\.6\.[0-9]+$"
OLLAMA_VERSION_PATTERN = r"^[0-9]+\.[0-9]+\.[0-9]+$"
MODEL_NAME_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$"
LOCAL_EMBEDDING_MODEL = "bge-m3"
LOCAL_EMBEDDING_DIMENSION = 1024


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="MPR_", env_file=".env", extra="ignore")

    host: str = "127.0.0.1"
    port: int = Field(8080, ge=1, le=65535)
    data_dir: Path = Path("data")
    compose_file: Path = Path("compose.yaml")
    manage_local_services: bool = True
    api_key: SecretStr = SecretStr("")
    public_base_url: str = "http://localhost:8080"
    max_upload_mb: int = Field(25, ge=1, le=200)
    mineru_mode: Literal["http", "cli"] = "http"
    mineru_protocol: Literal["3.1", "4.1"] = "3.1"
    mineru_base_url: str = "http://127.0.0.1:8000"
    mineru_api_key: SecretStr = SecretStr("")
    mineru_command: str = ""
    mineru_tier: Literal["flash", "basic", "standard", "advanced"] = "standard"
    mineru_version: str = Field("3.1.15", pattern=MINERU_VERSION_PATTERN)
    mineru_parse_method: ParseMethod = "auto"
    mineru_language: MinerULanguage = "ch"
    parse_timeout_seconds: int = Field(900, ge=5, le=7200)
    storage_backend: Literal["minio", "local"] = "minio"
    minio_version: str = Field("RELEASE.2025-09-07T16-13-09Z", pattern=MINIO_VERSION_PATTERN)
    minio_endpoint: str = "localhost:19000"
    minio_access_key: SecretStr = SecretStr("local-development")
    minio_secret_key: SecretStr = SecretStr("local-development-change-this")
    minio_secure: bool = False
    minio_bucket: str = "multiparserag-images"
    minio_markdown_bucket: str = ""
    minio_region: str = "us-east-1"
    minio_public_base_url: str = "http://localhost:19000/multiparserag-images"
    milvus_version: str = Field("v2.6.14", pattern=MILVUS_VERSION_PATTERN)
    milvus_uri: str = "http://localhost:19530"
    milvus_token: SecretStr = SecretStr("")
    milvus_collection: str = Field(
        "multiparserag_chunks", max_length=255, pattern=r"^[A-Za-z_][A-Za-z0-9_]*$"
    )
    milvus_dataset_ids: str = ""
    embedding_base_url: str = "http://localhost:11434/v1"
    embedding_api_key: SecretStr = SecretStr("")
    embedding_model: str = ""
    embedding_dimension: int = Field(768, ge=2, le=32768)
    ollama_version: str = Field("0.40.22", pattern=OLLAMA_VERSION_PATTERN)
    ollama_model: str = Field(LOCAL_EMBEDDING_MODEL, pattern=MODEL_NAME_PATTERN)
    ollama_dimension: int = Field(LOCAL_EMBEDDING_DIMENSION, ge=2, le=32768)
    intent_provider: IntentProvider = "rules"
    openai_model: str = Field("gpt-5.4-mini", pattern=MODEL_NAME_PATTERN)
    openai_api_key: SecretStr = SecretStr("")
    deepseek_model: str = Field("deepseek-flash", pattern=MODEL_NAME_PATTERN)
    deepseek_api_key: SecretStr = SecretStr("")

    @property
    def dataset_ids(self) -> list[str]:
        return list(
            dict.fromkeys(x.strip() for x in self.milvus_dataset_ids.split(",") if x.strip())
        )

    @model_validator(mode="after")
    def validate_urls(self):
        for name in (
            "public_base_url",
            "mineru_base_url",
            "minio_public_base_url",
            "milvus_uri",
            "embedding_base_url",
        ):
            value = urlparse(getattr(self, name))
            if value.scheme not in {"http", "https"} or not value.netloc:
                raise ValueError(f"{name} must be an absolute HTTP(S) URL")
            if value.username or value.password or value.query or value.fragment:
                raise ValueError(f"{name} must not include credentials, query, or fragment")
        if "://" in self.minio_endpoint:
            raise ValueError("minio_endpoint must be host:port, without a URL scheme")
        if self.minio_markdown_bucket:
            if self.minio_markdown_bucket == self.minio_bucket:
                raise ValueError("Markdown and public images must use separate MinIO buckets")
            public_path = urlparse(self.minio_public_base_url).path.rstrip("/")
            if public_path != f"/{self.minio_bucket}":
                raise ValueError("MinIO public URL must end with the image bucket at the root")
        if any(not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", dataset) for dataset in self.dataset_ids):
            raise ValueError("MPR_MILVUS_DATASET_IDS contains an invalid dataset ID")
        self.embedding_model = self.embedding_model.strip()
        if (
            self.host not in {"localhost", "127.0.0.1", "::1"}
            and not self.api_key.get_secret_value()
        ):
            raise ValueError("MPR_API_KEY is required when binding beyond localhost")
        return self
