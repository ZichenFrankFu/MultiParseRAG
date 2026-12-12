import json
import os
import tempfile
from hashlib import sha256
from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr

from .config import (
    LOCAL_EMBEDDING_DIMENSION,
    LOCAL_EMBEDDING_MODEL,
    MILVUS_VERSION_PATTERN,
    MINERU_VERSION_PATTERN,
    MINIO_VERSION_PATTERN,
    MODEL_NAME_PATTERN,
    OLLAMA_VERSION_PATTERN,
    IntentProvider,
    MinerULanguage,
    ParseMethod,
    Settings,
)
from .models import StrictModel

ServiceName = Literal["mineru", "minio", "milvus", "embeddings"]
SERVICE_NAMES: tuple[ServiceName, ...] = ("mineru", "minio", "milvus", "embeddings")
LOOPBACK = {"127.0.0.1", "localhost", "::1"}
MINERU_LEGACY_VERSION = "4.1.7"
SERVICE_SETTINGS_VERSION = 2
LOCAL_MINIO_ENDPOINT = "127.0.0.1:19000"
LOCAL_MILVUS_URI = "http://127.0.0.1:19530"
LOCAL_OLLAMA_URL = "http://127.0.0.1:11435"


class ServiceOptions(StrictModel):
    """Overrides made in the workbench. Unset fields inherit the app's launch settings."""

    managed: list[ServiceName] | None = Field(None, max_length=4)
    mineru_mode: Literal["http", "cli"] | None = None
    mineru_protocol: Literal["3.1", "4.1"] | None = None
    mineru_base_url: str | None = None
    mineru_command: str | None = None
    mineru_tier: Literal["flash", "basic", "standard", "advanced"] | None = None
    mineru_api_key: SecretStr | None = None
    mineru_version: str | None = Field(None, pattern=MINERU_VERSION_PATTERN)
    mineru_parse_method: ParseMethod | None = None
    mineru_language: MinerULanguage | None = None
    parse_timeout_seconds: int | None = Field(None, ge=5, le=7200)
    storage_backend: Literal["minio", "local"] | None = None
    minio_version: str | None = Field(None, pattern=MINIO_VERSION_PATTERN)
    minio_endpoint: str | None = None
    minio_secure: bool | None = None
    minio_bucket: str | None = None
    minio_markdown_bucket: str | None = None
    minio_region: str | None = None
    minio_public_base_url: str | None = None
    minio_access_key: SecretStr | None = None
    minio_secret_key: SecretStr | None = None
    milvus_version: str | None = Field(None, pattern=MILVUS_VERSION_PATTERN)
    milvus_uri: str | None = None
    milvus_collection: str | None = None
    milvus_dataset_ids: str | None = None
    milvus_token: SecretStr | None = None
    embedding_base_url: str | None = None
    embedding_model: str | None = None
    embedding_dimension: int | None = Field(None, ge=2, le=32768)
    embedding_api_key: SecretStr | None = None
    ollama_version: str | None = Field(None, pattern=OLLAMA_VERSION_PATTERN)
    ollama_model: str | None = Field(None, pattern=MODEL_NAME_PATTERN)
    ollama_dimension: int | None = Field(None, ge=2, le=32768)
    intent_provider: IntentProvider | None = None
    openai_model: str | None = Field(None, pattern=MODEL_NAME_PATTERN)
    openai_api_key: SecretStr | None = None
    deepseek_model: str | None = Field(None, pattern=MODEL_NAME_PATTERN)
    deepseek_api_key: SecretStr | None = None

    def overrides(self) -> dict:
        return self.model_dump(exclude_none=True, exclude={"managed"})

    def resolve(self, base: Settings) -> Settings:
        values = base.model_dump()
        values.update(self.overrides())
        if self.milvus_collection == "":
            values["milvus_collection"] = base.milvus_collection
        managed = self.managed or []
        if managed and base.host not in LOOPBACK:
            raise ValueError("仅本机工作台可以管理服务进程。")
        if "mineru" in managed:
            values.update(
                mineru_mode="cli",
                mineru_protocol="3.1",
            )
        if "minio" in managed:
            values.update(
                storage_backend="minio",
                minio_endpoint=LOCAL_MINIO_ENDPOINT,
                minio_secure=False,
                minio_bucket="multiparserag-images",
                minio_markdown_bucket="multiparserag-markdown",
                minio_region="us-east-1",
                minio_public_base_url=f"http://{LOCAL_MINIO_ENDPOINT}/multiparserag-images",
                minio_access_key=base.minio_access_key,
                minio_secret_key=base.minio_secret_key,
            )
        if "milvus" in managed:
            values.update(
                milvus_uri=LOCAL_MILVUS_URI,
                milvus_token=SecretStr(""),
                milvus_dataset_ids=values["milvus_dataset_ids"] or "papers",
            )
        if "embeddings" in managed:
            values.update(
                embedding_base_url=f"{LOCAL_OLLAMA_URL}/v1",
                embedding_model=values["ollama_model"],
                embedding_dimension=values["ollama_dimension"],
                embedding_api_key=SecretStr(""),
            )
            if "milvus" in managed and not self.milvus_collection:
                model = values["embedding_model"]
                dimension = values["embedding_dimension"]
                if (model, dimension) == (LOCAL_EMBEDDING_MODEL, LOCAL_EMBEDDING_DIMENSION):
                    values["milvus_collection"] = "multiparserag_chunks_bge_m3"
                else:
                    signature = sha256(f"{model}\n{dimension}".encode()).hexdigest()[:12]
                    values["milvus_collection"] = f"multiparserag_chunks_{signature}"
        settings = Settings.model_validate(values)
        if "mineru" in managed:
            settings.mineru_command = str(mineru_binary(settings))
        return settings

    @classmethod
    def public(cls, settings: Settings, managed: list[ServiceName]) -> "ServiceOptions":
        options = cls(managed=managed)
        for name in cls.model_fields.keys() - {"managed"}:
            value = getattr(settings, name)
            if not isinstance(value, SecretStr):
                setattr(options, name, value)
        return options

    def save(self, path: Path):
        options = self.model_dump(exclude_none=True)
        for name in options:
            value = getattr(self, name)
            if isinstance(value, SecretStr):
                options[name] = value.get_secret_value()
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent, delete=False
        ) as handle:
            temporary = Path(handle.name)
            try:
                json.dump(
                    {"version": SERVICE_SETTINGS_VERSION, "options": options},
                    handle,
                    ensure_ascii=False,
                    indent=2,
                )
                handle.close()
                os.replace(temporary, path)
            finally:
                temporary.unlink(missing_ok=True)


def runtime_root(settings: Settings) -> Path:
    return settings.compose_file.resolve().parent / "components"


def legacy_component(settings: Settings, relative: str) -> Path:
    return runtime_root(settings).with_name(".runtime") / relative


def migrate_component(settings: Settings, relative: str) -> Path:
    target = runtime_root(settings) / relative
    source = legacy_component(settings, relative)
    if not target.exists() and source.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        source.rename(target)
    return target


def mineru_root(settings: Settings) -> Path:
    return runtime_root(settings) / f"mineru-{settings.mineru_version}"


def mineru_binary(settings: Settings) -> Path:
    executable = "Scripts/mineru.exe" if os.name == "nt" else "bin/mineru"
    return mineru_root(settings) / executable


def mineru_python(settings: Settings) -> Path:
    executable = "Scripts/python.exe" if os.name == "nt" else "bin/python"
    return mineru_root(settings) / executable


def mineru_target_version(settings: Settings) -> str:
    return settings.mineru_version if settings.mineru_protocol == "3.1" else MINERU_LEGACY_VERSION


class ServiceState(StrictModel):
    status: Literal["idle", "working", "ready", "failed"] = "idle"
    detail: str = ""


class ServiceConfiguration(StrictModel):
    editable: bool
    runtime_dir: str
    options: ServiceOptions
    effective: ServiceOptions
    milvus_collection_automatic: bool = False
    services: dict[ServiceName, ServiceState]
