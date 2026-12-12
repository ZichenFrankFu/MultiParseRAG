"""Built-in inputs for exercising the configured services from the workbench."""

from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from .adapters.embeddings import Embeddings
from .adapters.mineru import MinerU
from .adapters.storage import AssetStorage
from .models import Asset, EmbeddingExample, MinerUExample, ServiceError

SAMPLES = Path(__file__).parent / "static" / "examples"


def parse_sample(parser: MinerU) -> MinerUExample:
    with TemporaryDirectory(prefix="multiparserag-example-") as directory:
        path = parser.parse(SAMPLES / "sample-report.pdf", Path(directory), str(uuid4()))
        with path.open(encoding="utf-8") as source:
            markdown = source.read(12000).strip()
        if not markdown:
            raise ServiceError("MinerU 已返回结果，Markdown 内容为空。")
    return MinerUExample(
        mode=parser.settings.mineru_mode, tier=parser.settings.mineru_tier, markdown=markdown
    )


def publish_sample(storage: AssetStorage) -> Asset:
    if storage.settings.storage_backend == "local":
        try:
            storage = AssetStorage(storage.settings.model_copy(update={"storage_backend": "minio"}))
        except ValueError as exc:
            raise ServiceError("MinIO 服务地址无效，请检查 MPR_MINIO_ENDPOINT。", 503) from exc
    image = SAMPLES / "sample-chart.png"
    return storage.publish("connection-example", image, image.name)


def embed_sample(embeddings: Embeddings) -> EmbeddingExample:
    text = "项目试点为期四周。"
    vector = embeddings.embed([text])[0]
    return EmbeddingExample(
        text=text, model=embeddings.model, dimension=len(vector), vector_preview=vector[:8]
    )
