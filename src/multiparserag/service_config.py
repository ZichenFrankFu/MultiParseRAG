import json
import os
import tempfile
from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr

from .config import Settings
from .models import StrictModel

ServiceName = Literal["mineru", "minio", "milvus", "embeddings"]
SERVICE_NAMES: tuple[ServiceName, ...] = ("mineru", "minio", "milvus", "embeddings")
LOOPBACK = {"127.0.0.1", "localhost", "::1"}
MINERU_VERSION = "3.1.15"
MINERU_LEGACY_VERSION = "4.1.7"
SERVICE_SETTINGS_VERSION = 2
LOCAL_MINIO_ENDPOINT = "127.0.0.1:19000"
LOCAL_MILVUS_URI = "http://127.0.0.1:19530"
LOCAL_OLLAMA_URL = "http://127.0.0.1:11435"
LOCAL_EMBEDDING_MODEL = "bge-m3"
LOCAL_EMBEDDING_DIMENSION = 1024


class ServiceOptions(StrictModel):
    """Overrides made in the workbench. Unset fields inherit the app's launch settings."""

    managed: list[ServiceName] | None = Field(None, max_length=4)
    mineru_mode: Literal["http", "cli"] | None = None
    mineru_protocol: Literal["3.1", "4.1"] | None = None
    mineru_base_url: str | None = None
    mineru_tier: Literal["flash", "basic", "standard", "advanced"] | None = None
    mineru_api_key: SecretStr | None = None
    storage_backend: Literal["minio", "local"] | None = None
    minio_endpoint: str | None = None
    minio_secure: bool | None = None
    minio_bucket: str | None = None
    minio_markdown_bucket: str | None = None
    minio_region: str | None = None
    minio_public_base_url: str | None = None
    minio_access_key: SecretStr | None = None
    minio_secret_key: SecretStr | None = None
    milvus_uri: str | None = None
    milvus_collection: str | None = None
    milvus_dataset_ids: str | None = None
    milvus_token: SecretStr | None = None
    embedding_base_url: str | None = None
    embedding_model: str | None = None
    embedding_dimension: int | None = Field(None, ge=2, le=32768)
    embedding_api_key: SecretStr | None = None

    def overrides(self) -> dict:
        return self.model_dump(exclude_none=True, exclude={"managed"})

    def resolve(self, base: Settings) -> Settings:
        values = base.model_dump()
        values.update(self.overrides())
        managed = self.managed or []
        if managed and base.host not in LOOPBACK:
            raise ValueError("仅本机工作台可以管理服务进程。")
        if "mineru" in managed:
            values.update(
                mineru_mode="cli",
                mineru_protocol="3.1",
                mineru_command=str(mineru_binary(base)),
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
                embedding_model=LOCAL_EMBEDDING_MODEL,
                embedding_dimension=LOCAL_EMBEDDING_DIMENSION,
                embedding_api_key=SecretStr(""),
            )
            if "milvus" in managed and not self.milvus_collection:
                values["milvus_collection"] = "multiparserag_chunks_bge_m3"
        return Settings.model_validate(values)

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
    return settings.compose_file.resolve().parent / ".runtime"


def mineru_root(settings: Settings) -> Path:
    return runtime_root(settings) / f"mineru-{MINERU_VERSION}"


def mineru_binary(settings: Settings) -> Path:
    executable = "Scripts/mineru.exe" if os.name == "nt" else "bin/mineru"
    return mineru_root(settings) / executable


def mineru_target_version(settings: Settings) -> str:
    return MINERU_VERSION if settings.mineru_protocol == "3.1" else MINERU_LEGACY_VERSION


class ServiceState(StrictModel):
    status: Literal["idle", "working", "ready", "failed"] = "idle"
    detail: str = ""


class ServiceConfiguration(StrictModel):
    editable: bool
    runtime_dir: str
    options: ServiceOptions
    effective: ServiceOptions
    services: dict[ServiceName, ServiceState]
