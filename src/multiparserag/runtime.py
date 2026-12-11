import logging
from contextlib import contextmanager
from threading import Lock

from .config import Settings
from .models import ServiceError
from .pipeline import Pipeline
from .repository import Repository
from .service_config import (
    LOOPBACK,
    SERVICE_NAMES,
    ServiceConfiguration,
    ServiceOptions,
    ServiceState,
)
from .services import ServiceSupervisor

logger = logging.getLogger(__name__)


class Runtime:
    """Keep one consistent set of adapters across each running operation."""

    def __init__(self, settings: Settings, repository: Repository):
        self.base = settings
        self.repository = repository
        self.path = settings.data_dir / "service-settings.json"
        self.lock = Lock()
        self.active = 0
        self.options = ServiceOptions()
        self.editable = settings.host in LOOPBACK
        if self.editable and self.path.is_file():
            try:
                restored = ServiceOptions.model_validate_json(self.path.read_text(encoding="utf-8"))
                self.pipeline = self._build(restored)
                self.options = restored
                return
            except (OSError, ValueError):
                logger.warning("Ignoring invalid service-settings.json")
        self.pipeline = self._build(self.options)

    def _build(self, options: ServiceOptions) -> Pipeline:
        settings = options.resolve(self.base)
        supervisor = ServiceSupervisor(settings, self.base, options.managed or [])
        return Pipeline(settings, self.repository, supervisor)

    def configuration(self, editable: bool) -> ServiceConfiguration:
        with self.lock:
            managed = self.options.managed or []
            available = self.options.model_copy(update={"managed": []}).resolve(self.base)
            return ServiceConfiguration(
                editable=editable,
                options=ServiceOptions.public(available, managed),
                effective=ServiceOptions.public(self.pipeline.settings, managed),
                services={
                    name: self.pipeline.services.states.get(name, ServiceState())
                    for name in SERVICE_NAMES
                },
            )

    def configure(self, changes: ServiceOptions):
        with self.lock:
            if self.active:
                raise ServiceError("有任务正在使用服务。请在任务完成后保存配置。", 409)
            options = ServiceOptions.model_validate(
                {**self.options.model_dump(), **changes.model_dump(exclude_none=True)}
            )
            try:
                # Validate the saved external settings even if a local service is selected.
                options.model_copy(update={"managed": []}).resolve(self.base)
                pipeline = self._build(options)
                options.save(self.path)
            except ValueError as exc:
                raise ServiceError(
                    "服务配置无效，请检查地址、存储桶、知识库与向量维度。", 422
                ) from exc
            except OSError as exc:
                raise ServiceError("无法保存服务配置，请检查数据目录写权限。", 503) from exc
            current = self.pipeline
            self.pipeline = pipeline
            self.options = options
            current.vectors.close()

    @contextmanager
    def operation(self):
        with self.lock:
            pipeline = self.pipeline
            self.active += 1
        try:
            yield pipeline
        finally:
            with self.lock:
                self.active -= 1

    def convert(self, document_id: str):
        with self.operation() as pipeline:
            pipeline.convert(document_id)
