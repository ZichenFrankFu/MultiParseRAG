import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from threading import Lock

import httpx

from .adapters.storage import initialize_buckets, minio_client
from .config import Settings
from .models import ServiceError
from .service_config import (
    LOCAL_OLLAMA_URL,
    MINERU_VERSION,
    SERVICE_NAMES,
    ServiceName,
    ServiceState,
    mineru_binary,
    mineru_root,
)

DOCKER_SERVICES = {
    "minio": ("minio", "http://127.0.0.1:19000/minio/health/ready", (19000, 19001)),
    "milvus": ("milvus", "http://127.0.0.1:19091/healthz", (19530, 19091)),
    "embeddings": ("ollama", f"{LOCAL_OLLAMA_URL}/api/tags", (11435,)),
}


class ServiceSupervisor:
    def __init__(self, settings: Settings, base: Settings, managed: list[ServiceName]):
        self.settings = settings
        self.base = base
        self.managed = set(managed)
        self.states: dict[ServiceName, ServiceState] = {}
        self.locks = {name: Lock() for name in SERVICE_NAMES}
        self.docker_lock = Lock()
        self.storage_initialized = False

    def report(self, name: ServiceName, status: str, detail: str):
        self.states[name] = ServiceState(status=status, detail=detail)

    def ensure(self, name: ServiceName):
        if name not in self.managed:
            return
        try:
            with self.locks[name]:
                if name == "mineru":
                    self._mineru()
                else:
                    self._docker_service(name)
        except ServiceError as exc:
            self.report(name, "failed", exc.message)
            raise
        self.report(name, "ready", "本机服务已就绪")

    def _mineru(self):
        binary = mineru_binary(self.settings)
        if binary.is_file():
            return
        self.report("mineru", "working", "正在安装 MinerU 4.1.7")
        root = mineru_root(self.settings)
        root.parent.mkdir(parents=True, exist_ok=True)
        python = root / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        uv = shutil.which("uv")
        if uv:
            if not python.is_file():
                self._run(
                    [uv, "venv", "--python", sys.executable, str(root)],
                    120,
                    "MinerU 环境创建失败，请检查 Python 和数据目录。",
                )
            install = [uv, "pip", "install", "--python", str(python)]
        else:
            if not python.is_file():
                self._run(
                    [sys.executable, "-m", "venv", str(root)],
                    120,
                    "MinerU 环境创建失败，请检查 Python 和数据目录。",
                )
            install = [str(python), "-m", "pip", "install"]
        self._run(
            [*install, f"mineru=={MINERU_VERSION}"],
            900,
            "MinerU 安装失败，请检查 PyPI 访问和可用磁盘空间。",
        )
        if not binary.is_file():
            raise ServiceError("MinerU 安装完成后找不到 mineru-kit，请重试准备。", 503)

    @staticmethod
    def _docker_binary() -> str:
        docker = shutil.which("docker")
        if docker:
            return docker
        if os.name == "nt":
            candidate = Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / (
                "Docker/Docker/resources/bin/docker.exe"
            )
            if candidate.is_file():
                return str(candidate)
        raise ServiceError("找不到 Docker。请安装 Docker Desktop 或配置已有服务。", 503)

    def _docker(self) -> str:
        docker = self._docker_binary()
        probe = [docker, "info", "--format", "{{.ServerVersion}}"]
        try:
            self._run(probe, 15, "Docker Engine 尚未就绪。")
        except ServiceError:
            if os.name != "nt" and sys.platform != "darwin":
                raise
            try:
                self._run(
                    [docker, "desktop", "start", "--timeout", "120"],
                    135,
                    "Docker Desktop 未能启动。",
                )
            except ServiceError:
                if os.name != "nt":
                    raise
                desktop_app = Path(docker).resolve().parent.parent.parent / "Docker Desktop.exe"
                if not desktop_app.is_file():
                    raise
                try:
                    subprocess.Popen(
                        [str(desktop_app)],
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                except OSError as exc:
                    raise ServiceError("无法启动 Docker Desktop，请打开后重试。", 503) from exc
            deadline = time.monotonic() + 120
            while True:
                try:
                    self._run(probe, 10, "请完成 Docker Desktop 首次设置并重试。")
                    break
                except ServiceError:
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(2)
        return docker

    def _docker_service(self, name: ServiceName):
        service, health_url, ports = DOCKER_SERVICES[name]
        with httpx.Client(timeout=3, trust_env=False, follow_redirects=False) as client:
            if not self._healthy(client, health_url):
                self.report(name, "working", "正在启动 Docker 服务")
                with self.docker_lock:
                    if not self._healthy(client, health_url):
                        self._compose_up(service, ports)
                self.report(name, "working", f"等待 {service} 就绪")
                deadline = time.monotonic() + 180
                while not self._healthy(client, health_url):
                    if time.monotonic() >= deadline:
                        raise ServiceError(f"{service} 就绪超时，请检查 Docker 容器日志。", 503)
                    time.sleep(2)
            if name == "minio" and not self.storage_initialized:
                initialize_buckets(self.settings, minio_client(self.settings))
                self.storage_initialized = True
            if name == "embeddings":
                self._prepare_model(client)

    def _compose_up(self, service: str, ports: tuple[int, ...]):
        compose = self.base.compose_file.resolve()
        if not compose.is_file():
            raise ServiceError("找不到 compose.yaml，请从项目根目录启动工作台。", 503)
        docker = self._docker()
        env = os.environ.copy()
        env.update(
            MPR_MINIO_ACCESS_KEY=self.base.minio_access_key.get_secret_value(),
            MPR_MINIO_SECRET_KEY=self.base.minio_secret_key.get_secret_value(),
        )
        port_list = "、".join(map(str, ports))
        self._run(
            [docker, "compose", "-f", str(compose), "up", "-d", service],
            900,
            f"{service} 启动失败，请检查 Docker 日志、镜像下载和端口 {port_list}。",
            env=env,
        )

    def _prepare_model(self, client: httpx.Client):
        model = self.settings.embedding_model
        try:
            response = client.post(f"{LOCAL_OLLAMA_URL}/api/show", json={"model": model})
            if response.status_code == 404:
                self.report("embeddings", "working", f"正在下载 {model}")
                response = client.post(
                    f"{LOCAL_OLLAMA_URL}/api/pull",
                    json={"model": model, "stream": False},
                    timeout=httpx.Timeout(1800, connect=5),
                )
                response.raise_for_status()
                if response.json().get("status") != "success":
                    raise ServiceError(f"{model} 下载尚未完成，请重试准备。", 503)
            response.raise_for_status()
        except (httpx.HTTPError, ValueError) as exc:
            raise ServiceError(
                f"{model} 准备失败，请检查 Ollama 日志及模型下载网络。", 503
            ) from exc

    @staticmethod
    def _healthy(client: httpx.Client, url: str) -> bool:
        try:
            return client.get(url).status_code == 200
        except httpx.HTTPError:
            return False

    @staticmethod
    def _run(command: list[str], timeout: int, error: str, **options):
        try:
            subprocess.run(
                command,
                check=True,
                timeout=timeout,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                **options,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise ServiceError(error, 503) from exc
