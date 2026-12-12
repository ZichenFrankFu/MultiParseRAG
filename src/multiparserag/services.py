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
    SERVICE_NAMES,
    ServiceName,
    ServiceState,
    legacy_component,
    migrate_component,
    mineru_python,
    runtime_root,
)
from .service_images import ServiceImages

DOCKER_SERVICES = {
    "minio": ("minio", "http://127.0.0.1:19000/minio/health/ready", (19000, 19001)),
    "milvus": ("milvus", "http://127.0.0.1:19091/healthz", (19530, 19091)),
    "embeddings": ("ollama", f"{LOCAL_OLLAMA_URL}/api/tags", (11435,)),
}
# MinerU 3.1 expects iterable PDFText characters and PdfImage.get_pos().
MINERU_PDF_VERSIONS = {"pdftext": "0.6.3", "pypdfium2": "4.30.0"}


class ServiceSupervisor:
    def __init__(self, settings: Settings, base: Settings, managed: list[ServiceName]):
        self.settings = settings
        self.base = base
        self.managed = set(managed)
        self.root = runtime_root(base)
        self.states: dict[ServiceName, ServiceState] = {}
        self.locks = {name: Lock() for name in SERVICE_NAMES}
        self.docker_lock = Lock()
        self.archives: dict[str, tuple[Path, ...]] = {}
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
        except OSError as exc:
            message = "无法写入项目的 components 目录，请检查文件占用、写权限和磁盘空间。"
            self.report(name, "failed", message)
            raise ServiceError(message, 503) from exc
        detail = (
            f"MinerU {self.settings.mineru_version} 已安装"
            if name == "mineru"
            else "本机服务已就绪"
        )
        self.report(name, "ready", detail)

    def _mineru(self):
        version = self.settings.mineru_version
        root = migrate_component(self.settings, f"mineru-{version}")
        cache = migrate_component(self.settings, "python-cache")
        migrate_component(self.settings, f"models/mineru-{version}")
        python = mineru_python(self.settings)
        expected = {"mineru": version, **MINERU_PDF_VERSIONS}
        installed = self._mineru_versions(python, list(expected))
        if installed == list(expected.values()):
            return
        root.parent.mkdir(parents=True, exist_ok=True)
        uv = shutil.which("uv")
        install = (
            [uv, "pip", "install", "--python", str(python), "--cache-dir", str(cache)]
            if uv
            else [str(python), "-m", "pip", "install", "--cache-dir", str(cache)]
        )
        pdf = [f"{name}=={pin}" for name, pin in MINERU_PDF_VERSIONS.items()]
        if installed[:1] == [version]:
            self.report("mineru", "working", f"正在修复 MinerU {version} 的 PDF 解析依赖")
            self._run(
                [*install, *pdf],
                300,
                "MinerU PDF 依赖准备失败，请查看 components/logs/services.log。",
            )
        else:
            self._install_mineru(version, root, python, uv, install, pdf)
        if self._mineru_versions(python, list(expected)) != list(expected.values()):
            raise ServiceError(f"MinerU {version} 或 PDF 解析依赖的版本校验失败。", 503)

    def _install_mineru(
        self,
        version: str,
        root: Path,
        python: Path,
        uv: str | None,
        install: list[str],
        pdf: list[str],
    ):
        self.report("mineru", "working", f"正在安装 MinerU {version}")
        if uv:
            self._run(
                [uv, "venv", "--clear", "--python", sys.executable, str(root)],
                120,
                "MinerU 环境创建失败，请检查 Python 和 components 目录。",
            )
            if sys.platform != "darwin":
                install += ["--torch-backend", "cpu"]
        else:
            self._run(
                [sys.executable, "-m", "venv", "--clear", str(root)],
                120,
                "MinerU 环境创建失败，请检查 Python 和 components 目录。",
            )
            if sys.platform != "darwin":
                self._run(
                    [
                        *install,
                        "--index-url",
                        "https://download.pytorch.org/whl/cpu",
                        "torch==2.9.1",
                        "torchvision==0.24.1",
                    ],
                    900,
                    "下载 MinerU 所需的 CPU PyTorch 失败，请查看 components/logs/services.log。",
                )
        self._run(
            [
                *install,
                f"mineru[pipeline]=={version}",
                "torch==2.9.1",
                "torchvision==0.24.1",
                *pdf,
                "httpx[socks]",
                "requests[socks]",
            ],
            900,
            "MinerU 安装失败，请查看 components/logs/services.log。",
        )

    def _mineru_versions(self, python: Path, packages: list[str]) -> list[str]:
        if not python.is_file():
            return []
        # The venv's console launcher may retain its original absolute path after migration.
        script = (
            "import sys\n"
            "from importlib.metadata import version, PackageNotFoundError\n"
            "for package in sys.argv[1:]:\n"
            "    try: print(version(package))\n"
            "    except PackageNotFoundError: print('-')"
        )
        versions = self._run(
            [str(python), "-c", script, *packages], 30, "无法验证本机 MinerU 环境。", capture=True
        )
        return versions.splitlines()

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
            with self.docker_lock:
                archives = self.archives.get(service, ())
                if (
                    not archives
                    or not all(path.is_file() for path in archives)
                    or not self._healthy(client, health_url)
                ):
                    self.report(name, "working", f"正在准备并启动 {service}")
                    self.archives[service] = self._compose_up(service, ports)
                    if name == "minio":
                        self.storage_initialized = False
            if not self._healthy(client, health_url):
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

    def _compose_up(self, service: str, ports: tuple[int, ...]) -> tuple[Path, ...]:
        compose = self.base.compose_file.resolve()
        if not compose.is_file():
            raise ServiceError("找不到 compose.yaml，请从项目根目录启动工作台。", 503)
        docker = self._docker()
        env = os.environ.copy()
        env.update(
            MPR_RUNTIME_DIR=self.root.as_posix(),
            MPR_MINIO_ACCESS_KEY=self.base.minio_access_key.get_secret_value(),
            MPR_MINIO_SECRET_KEY=self.base.minio_secret_key.get_secret_value(),
            MPR_MINIO_VERSION=self.settings.minio_version,
            MPR_MILVUS_VERSION=self.settings.milvus_version,
            MPR_OLLAMA_VERSION=self.settings.ollama_version,
        )
        command = [docker, "compose", "-f", str(compose)]
        migrate_component(self.settings, "images")
        archives = ServiceImages(self.root, self._run).prepare(docker, command, service, env)
        if service == "ollama":
            model_dir = "models/ollama"
            if (
                not (self.root / model_dir).exists()
                and legacy_component(self.settings, model_dir).is_dir()
            ):
                self._run(
                    [*command, "stop", "ollama"],
                    60,
                    "停止旧 Ollama 容器失败，模型缓存迁移尚未开始。",
                    env=env,
                )
            migrate_component(self.settings, model_dir).mkdir(parents=True, exist_ok=True)
        port_list = "、".join(map(str, ports))
        self._run(
            [*command, "up", "-d", "--no-build", "--pull", "never", service],
            900,
            f"{service} 启动失败，请检查端口 {port_list} 和 components/logs/services.log。",
            env=env,
        )
        return archives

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

    def _run(
        self, command: list[str], timeout: int, error: str, *, capture=False, **options
    ) -> str:
        try:
            if capture:
                result = subprocess.run(
                    command,
                    check=True,
                    timeout=timeout,
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    encoding="utf-8",
                    errors="replace",
                    **options,
                )
                return result.stdout.strip()
            log_dir = self.root / "logs"
            log_dir.mkdir(parents=True, exist_ok=True)
            with (log_dir / "services.log").open("ab") as log:
                subprocess.run(
                    command,
                    check=True,
                    timeout=timeout,
                    stdin=subprocess.DEVNULL,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                    **options,
                )
            return ""
        except (OSError, subprocess.SubprocessError) as exc:
            raise ServiceError(error, 503) from exc
