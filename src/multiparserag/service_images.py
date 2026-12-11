"""Project-local copies of the exact images used by the Compose services."""

import json
import re
from pathlib import Path

from .models import ServiceError


class ServiceImages:
    def __init__(self, root: Path, run):
        self.directory = root / "images"
        self.run = run

    def prepare(self, docker: str, compose: list[str], service: str, env: dict) -> tuple[Path, ...]:
        platform = self.run(
            [docker, "version", "--format", "{{.Server.Os}}-{{.Server.Arch}}"],
            15,
            "无法读取 Docker Engine 的平台。",
            capture=True,
        )
        if not re.fullmatch(r"linux-(amd64|arm64)", platform):
            raise ServiceError("本机服务需要 Docker 的 Linux 容器模式（AMD64 或 ARM64）。", 503)
        value = self.run(
            [*compose, "config", "--format", "json", service],
            30,
            "无法读取 Compose 配置，请检查项目的 compose.yaml。",
            capture=True,
            env=env,
        )
        try:
            services = json.loads(value)["services"]
            if not isinstance(services, dict) or service not in services:
                raise ValueError("target service is missing")
            return tuple(
                self._prepare_image(docker, compose, platform, name, spec, env)
                for name, spec in services.items()
            )
        except (TypeError, KeyError, ValueError) as exc:
            raise ServiceError("Compose 未提供有效的服务镜像配置。", 503) from exc

    def _prepare_image(
        self, docker: str, compose: list[str], platform: str, name: str, spec: dict, env: dict
    ) -> Path:
        image = spec["image"]
        label = re.sub(r"[^a-zA-Z0-9._-]", "_", image)
        self.directory.mkdir(parents=True, exist_ok=True)
        archive = self.directory / f"{label}-{platform}.tar"
        metadata = archive.with_suffix(".json")
        expected = self._cached_image_id(archive, metadata, image)
        if expected:
            if self._installed_image_id(docker, image) == expected:
                return archive
            try:
                self.run(
                    [docker, "image", "load", "--input", str(archive)],
                    900,
                    f"无法导入 {name} 的本机镜像。",
                )
                if self._installed_image_id(docker, image) == expected:
                    return archive
            except ServiceError:
                # A truncated archive is replaced only after its replacement is saved.
                pass

        operation = "build" if spec.get("build") else "pull"
        self.run(
            [*compose, operation, name],
            1200,
            f"准备 {name} 镜像失败，请检查下载网络和 .runtime/logs/services.log。",
            env=env,
        )
        image_id = self._installed_image_id(docker, image)
        if image_id is None:
            raise ServiceError(f"准备后找不到 {name} 的指定版本镜像。", 503)

        partial = archive.with_suffix(".pending")
        partial_metadata = metadata.with_suffix(".json.pending")
        try:
            self.run(
                [docker, "image", "save", "--output", str(partial), image],
                900,
                f"保存 {name} 镜像到项目目录失败，请检查磁盘空间。",
            )
            length = partial.stat().st_size
            if not length:
                raise ServiceError(f"{name} 镜像文件为空。", 503)
            partial_metadata.write_text(
                json.dumps({"image": image, "id": image_id, "bytes": length}),
                encoding="utf-8",
            )
            partial.replace(archive)
            partial_metadata.replace(metadata)
        finally:
            partial.unlink(missing_ok=True)
            partial_metadata.unlink(missing_ok=True)
        return archive

    @staticmethod
    def _cached_image_id(archive: Path, metadata: Path, image: str) -> str | None:
        try:
            value = json.loads(metadata.read_text(encoding="utf-8"))
            image_id = value["id"]
            if (
                value["image"] == image
                and re.fullmatch(r"sha256:[0-9a-f]{64}", image_id)
                and 0 < value["bytes"] == archive.stat().st_size
            ):
                return image_id
        except (OSError, KeyError, TypeError, ValueError):
            pass
        return None

    def _installed_image_id(self, docker: str, image: str) -> str | None:
        try:
            value = self.run(
                [docker, "image", "inspect", "--format", "{{.Id}}", image],
                15,
                f"无法读取本机镜像 {image}。",
                capture=True,
            )
        except ServiceError:
            return None
        return value if re.fullmatch(r"sha256:[0-9a-f]{64}", value) else None
