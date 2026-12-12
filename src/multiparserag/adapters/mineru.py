"""MinerU subprocess and external file-parse integrations."""

import os
import shutil
import stat
import subprocess
import tempfile
import time
import zipfile
from pathlib import Path, PurePosixPath

import httpx

from ..config import Settings
from ..models import ServiceError
from ..service_config import migrate_component, mineru_binary, mineru_python

MAX_ARCHIVE_BYTES = 128 * 1024 * 1024
MAX_EXPANDED_BYTES = 512 * 1024 * 1024


def unpack_result(archive: Path, output: Path) -> Path:
    output.mkdir(parents=True, exist_ok=True)
    try:
        with zipfile.ZipFile(archive) as bundle:
            entries = bundle.infolist()
            if len(entries) > 5000 or sum(item.file_size for item in entries) > MAX_EXPANDED_BYTES:
                raise ServiceError("MinerU 输出超过解压限制。")
            for item in entries:
                path = PurePosixPath(item.filename)
                mode = item.external_attr >> 16
                if (
                    path.is_absolute()
                    or ".." in path.parts
                    or "\\" in item.filename
                    or ":" in item.filename
                    or stat.S_ISLNK(mode)
                ):
                    raise ServiceError("MinerU 输出包含不安全的文件路径。")
                target = output.joinpath(*path.parts)
                if item.is_dir():
                    target.mkdir(parents=True, exist_ok=True)
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with bundle.open(item) as source, target.open("wb") as dest:
                        shutil.copyfileobj(source, dest)
    except (zipfile.BadZipFile, RuntimeError) as exc:
        raise ServiceError("MinerU 未返回有效的结果 ZIP。") from exc
    return result_markdown(output)


def result_markdown(output: Path) -> Path:
    markdown = [path for path in output.rglob("*.md") if path.is_file() and not path.is_symlink()]
    if len(markdown) != 1:
        raise ServiceError("单文档结果包必须包含一份 Markdown。")
    return markdown[0]


class MinerU:
    def __init__(self, settings: Settings):
        self.settings = settings

    def parse(self, source: Path, work_dir: Path, request_id: str) -> Path:
        archive = work_dir / "mineru.zip"
        if not archive.exists():
            if self.settings.mineru_mode == "cli":
                self._cli(source, archive)
            else:
                self._http(source, archive, request_id)
        return unpack_result(archive, work_dir / "raw")

    @property
    def command(self) -> str:
        return self.settings.mineru_command or (
            "mineru" if self.settings.mineru_protocol == "3.1" else "mineru-kit"
        )

    def _command_args(self) -> list[str]:
        if self.settings.mineru_protocol == "3.1" and self.command == str(
            mineru_binary(self.settings)
        ):
            return [str(mineru_python(self.settings)), "-m", "mineru.cli.client"]
        return [self.command]

    def check_ready(self) -> str:
        if self.settings.mineru_mode == "cli":
            if not shutil.which(self._command_args()[0]):
                raise ServiceError("未找到 MinerU CLI，请检查命令路径。", 503)
            return "MinerU CLI 已就绪，模型将在首次解析时加载"
        base = self.settings.mineru_base_url.rstrip("/")
        key = self.settings.mineru_api_key.get_secret_value()
        headers = {"Authorization": f"Bearer {key}"} if key else {}
        route = "/file_parse" if self.settings.mineru_protocol == "3.1" else "/v1/file_parse"
        try:
            response = httpx.get(f"{base}/openapi.json", headers=headers, timeout=10)
            response.raise_for_status()
            payload = response.json()
            if not isinstance(payload, dict) or route not in (payload.get("paths") or {}):
                raise ServiceError(f"MinerU API 缺少 {route}，请核对所选协议。", 503)
        except (httpx.HTTPError, ValueError) as exc:
            raise ServiceError(f"无法验证 MinerU API（{base}）。", 503) from exc
        return f"MinerU {self.settings.mineru_protocol} API 已连接"

    def _cli(self, source: Path, archive: Path):
        command = self._command_args()
        binary = shutil.which(command[0])
        if not binary:
            raise ServiceError("找不到 MinerU 命令，请检查本机运行目录或已配置的命令路径。", 503)
        if self.settings.mineru_protocol == "3.1":
            self._cli_31([binary, *command[1:]], source, archive)
            return
        temporary = archive.with_name("result.pending.zip")
        temporary.unlink(missing_ok=True)
        env = {**os.environ, "MINERU_TELEMETRY_DISABLED": "1"}
        try:
            # Argument list avoids shell interpolation; filename is a server-generated source.pdf.
            subprocess.run(
                [
                    binary,
                    "parse",
                    str(source.resolve()),
                    "-o",
                    str(temporary.resolve()),
                    "--format",
                    "zip",
                    "--tier",
                    self.settings.mineru_tier,
                    "--ocr-mode",
                    "auto",
                ],
                check=True,
                timeout=self.settings.parse_timeout_seconds,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=env,
            )
        except subprocess.TimeoutExpired as exc:
            raise ServiceError("MinerU 解析超时，请缩小文档或提高超时设置。", 504) from exc
        except (OSError, subprocess.CalledProcessError) as exc:
            raise ServiceError("MinerU 命令执行失败，请检查推理环境与模型安装。") from exc
        if not temporary.is_file() or temporary.stat().st_size > MAX_ARCHIVE_BYTES:
            raise ServiceError("MinerU 输出缺失或超过 128 MiB。")
        temporary.replace(archive)

    def _cli_31(self, command: list[str], source: Path, archive: Path):
        models = migrate_component(self.settings, f"models/mineru-{self.settings.mineru_version}")
        no_proxy = os.environ.get("no_proxy") or os.environ.get("NO_PROXY", "")
        no_proxy = f"{no_proxy},127.0.0.1,localhost,::1".lstrip(",")
        with tempfile.TemporaryDirectory(prefix="mineru-", dir=archive.parent) as folder:
            work = Path(folder).resolve()
            env = {
                **os.environ,
                "HF_HOME": str(models / "huggingface"),
                "MODELSCOPE_CACHE": str(models / "modelscope"),
                "MINERU_DEVICE_MODE": "cpu",
                "MINERU_API_OUTPUT_ROOT": str(work / "tasks"),
                "MINERU_TELEMETRY_DISABLED": "1",
                "NO_PROXY": no_proxy,
                "no_proxy": no_proxy,
            }
            env.setdefault("MINERU_PROCESSING_WINDOW_SIZE", "1")
            threads = str(min(4, os.cpu_count() or 1))
            env.setdefault("OMP_NUM_THREADS", threads)
            env.setdefault("MKL_NUM_THREADS", threads)
            output = work / "result"
            try:
                with (archive.parent / "mineru.log").open("wb") as log:
                    subprocess.run(
                        [
                            *command,
                            "-p",
                            str(source.resolve()),
                            "-o",
                            str(output),
                            "-b",
                            "pipeline",
                            "-m",
                            self.settings.mineru_parse_method,
                            "-l",
                            self.settings.mineru_language,
                        ],
                        check=True,
                        timeout=self.settings.parse_timeout_seconds,
                        stdin=subprocess.DEVNULL,
                        stdout=log,
                        stderr=subprocess.STDOUT,
                        env=env,
                    )
            except subprocess.TimeoutExpired as exc:
                raise ServiceError("MinerU 解析超时，请查看任务目录的 mineru.log。", 504) from exc
            except (OSError, subprocess.CalledProcessError) as exc:
                raise ServiceError("MinerU 3.1 解析失败，请查看任务目录的 mineru.log。") from exc
            self._pack_31_output(output, archive)

    @staticmethod
    def _pack_31_output(output: Path, archive: Path):
        markdown = list(output.rglob("*.md"))
        if len(markdown) != 1:
            raise ServiceError("MinerU 3.1 未生成一份 Markdown，请查看任务目录的 mineru.log。")
        parsed = markdown[0].parent
        files = [
            path
            for path in parsed.rglob("*")
            if path.is_file()
            and not path.is_symlink()
            and (path.suffix in {".md", ".json"} or path.relative_to(parsed).parts[0] == "images")
        ]
        if len(files) > 5000 or sum(path.stat().st_size for path in files) > MAX_EXPANDED_BYTES:
            raise ServiceError("MinerU 输出超过存储限制。")
        temporary = archive.with_suffix(".part")
        try:
            with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED) as bundle:
                for path in sorted(files):
                    bundle.write(path, path.relative_to(parsed).as_posix())
            if temporary.stat().st_size > MAX_ARCHIVE_BYTES:
                raise ServiceError("MinerU 结果包超过 128 MiB。")
            temporary.replace(archive)
        finally:
            temporary.unlink(missing_ok=True)

    def _http(self, source: Path, archive: Path, request_id: str):
        base = self.settings.mineru_base_url.rstrip("/")
        headers = {}
        key = self.settings.mineru_api_key.get_secret_value()
        if key:
            headers["Authorization"] = f"Bearer {key}"
        if self.settings.mineru_protocol == "3.1":
            self._http_31(source, archive, base, headers)
            return
        route = f"{base}/v1/file_parse"
        # Own request ID and fixed same-origin paths: never follow untrusted result URLs.
        deadline = time.monotonic() + self.settings.parse_timeout_seconds
        try:
            with httpx.Client(headers=headers, timeout=60, follow_redirects=False) as client:
                with (
                    source.open("rb") as handle,
                    client.stream(
                        "POST",
                        route,
                        files={"file": ("source.pdf", handle, "application/pdf")},
                        data={
                            "request_id": request_id,
                            "output_formats": "default",
                            "tier": self.settings.mineru_tier,
                            "wait_timeout": "0",
                        },
                    ) as response,
                ):
                    if response.status_code == 200:
                        self._save_download(response, archive)
                        return
                    if response.status_code != 202:
                        raise ServiceError(f"MinerU 提交失败（HTTP {response.status_code}）。")
                while time.monotonic() < deadline:
                    response = client.get(f"{route}/{request_id}")
                    response.raise_for_status()
                    status = response.json().get("status")
                    if status == "completed":
                        with client.stream("GET", f"{route}/{request_id}/result") as result:
                            result.raise_for_status()
                            self._save_download(result, archive)
                        return
                    if status in {"failed", "canceled", "submission_unknown"}:
                        raise ServiceError(f"MinerU 任务状态：{status}。请求 ID：{request_id}")
                    time.sleep(2)
        except httpx.ConnectError as exc:
            raise ServiceError(
                f"MinerU 无法连接到 {base}。请在「连接与配置」准备本机 MinerU，"
                "或填写 file-parse-server 地址。",
                503,
            ) from exc
        except (httpx.HTTPError, ValueError) as exc:
            raise ServiceError(
                "MinerU 服务请求失败；请检查连接，重试将沿用原请求 ID。", 503
            ) from exc
        raise ServiceError("MinerU 等待超时；可重试同一任务获取已有结果。", 504)

    def _http_31(self, source: Path, archive: Path, base: str, headers: dict):
        timeout = httpx.Timeout(self.settings.parse_timeout_seconds, connect=5)
        try:
            with (
                httpx.Client(headers=headers, timeout=timeout, follow_redirects=False) as client,
                source.open("rb") as handle,
                client.stream(
                    "POST",
                    f"{base}/file_parse",
                    files={"files": ("source.pdf", handle, "application/pdf")},
                    data={
                        "backend": "pipeline",
                        "parse_method": self.settings.mineru_parse_method,
                        "lang_list": self.settings.mineru_language,
                        "return_md": "true",
                        "return_middle_json": "true",
                        "return_content_list": "true",
                        "return_images": "true",
                        "response_format_zip": "true",
                    },
                ) as response,
            ):
                response.raise_for_status()
                self._save_download(response, archive)
        except httpx.TimeoutException as exc:
            raise ServiceError("MinerU 3.1 等待解析结果超时。", 504) from exc
        except httpx.HTTPStatusError as exc:
            raise ServiceError(
                f"MinerU 3.1 解析请求失败（HTTP {exc.response.status_code}）。"
            ) from exc
        except httpx.HTTPError as exc:
            raise ServiceError(f"MinerU 3.1 无法连接到 {base}，请检查 API 地址。", 503) from exc

    @staticmethod
    def _save_download(response: httpx.Response, archive: Path):
        temporary = archive.with_suffix(".part")
        total = 0
        try:
            with temporary.open("wb") as handle:
                for chunk in response.iter_bytes():
                    total += len(chunk)
                    if total > MAX_ARCHIVE_BYTES:
                        raise ServiceError("MinerU 结果包超过 128 MiB。")
                    handle.write(chunk)
            if not zipfile.is_zipfile(temporary):
                raise ServiceError("MinerU 响应并非 ZIP 结果包，请核对服务版本和地址。")
            temporary.replace(archive)
        finally:
            temporary.unlink(missing_ok=True)
