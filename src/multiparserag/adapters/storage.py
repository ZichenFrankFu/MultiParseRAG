"""Publish extracted images and optionally store private Markdown in MinIO."""

import hashlib
import json
import shutil
from datetime import timedelta
from pathlib import Path
from urllib.parse import quote, urlsplit

import httpx
from minio import Minio
from minio.error import S3Error
from PIL import Image
from urllib3 import PoolManager
from urllib3.util.retry import Retry
from urllib3.util.timeout import Timeout

from ..config import Settings
from ..models import Asset, Document, MarkdownObject, PublishedLink, ServiceError, StorageLocation

FORMATS = {
    "PNG": ("png", "image/png"),
    "JPEG": ("jpg", "image/jpeg"),
    "WEBP": ("webp", "image/webp"),
    "GIF": ("gif", "image/gif"),
}


def minio_client(settings: Settings) -> Minio:
    return Minio(
        settings.minio_endpoint,
        access_key=settings.minio_access_key.get_secret_value(),
        secret_key=settings.minio_secret_key.get_secret_value(),
        secure=settings.minio_secure,
        http_client=PoolManager(timeout=Timeout(connect=3, read=30), retries=Retry(total=0)),
    )


class AssetStorage:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.client = minio_client(settings) if settings.storage_backend == "minio" else None

    @property
    def location(self) -> StorageLocation | None:
        if self.client is None:
            return None
        return StorageLocation(
            endpoint=self.settings.minio_endpoint,
            secure=self.settings.minio_secure,
            image_bucket=self.settings.minio_bucket,
            markdown_bucket=self.settings.minio_markdown_bucket,
        )

    def legacy_location(self, doc: Document) -> StorageLocation | None:
        if doc.storage_backend != "minio" or not (doc.assets or doc.markdown_object):
            return None
        current = self.location
        base = self.settings.minio_public_base_url.rstrip("/") + "/"
        artifact = doc.markdown_object
        if (
            current is None
            or any(not asset.url.startswith(base) for asset in doc.assets)
            or (artifact and artifact.endpoint != current.endpoint)
        ):
            raise ServiceError("请恢复发布该任务时的 MinIO 配置后再删除。", 409)
        return current.model_copy(
            update={
                "image_bucket": current.image_bucket if doc.assets else "",
                "markdown_bucket": artifact.bucket if artifact else "",
            }
        )

    def delete(self, document_id: str, location: StorageLocation):
        if self.client is None or (location.endpoint, location.secure) != (
            self.settings.minio_endpoint,
            self.settings.minio_secure,
        ):
            raise ServiceError(f"请连接此任务的 MinIO（{location.endpoint}）后重试删除。", 409)
        for bucket in dict.fromkeys([location.image_bucket, location.markdown_bucket]):
            if not bucket:
                continue
            try:
                for item in self.client.list_objects(
                    bucket, prefix=f"{document_id}/", recursive=True
                ):
                    self.client.remove_object(bucket, item.object_name)
            except S3Error as exc:
                if exc.code != "NoSuchBucket":
                    raise ServiceError(
                        "MinIO 对象删除失败，请检查存储桶的列出和删除权限。", 503
                    ) from exc
            except Exception as exc:
                raise ServiceError("MinIO 对象删除失败，请检查服务连接后重试。", 503) from exc

    def check_ready(self) -> str:
        if self.client is None:
            return "文档使用本地存储"
        buckets = [self.settings.minio_bucket]
        if self.settings.minio_markdown_bucket:
            buckets.append(self.settings.minio_markdown_bucket)
        try:
            missing = [name for name in buckets if not self.client.bucket_exists(name)]
        except Exception as exc:
            raise ServiceError(
                f"MinIO 无法访问存储桶（{self.settings.minio_endpoint}），请检查连接及凭证。", 503
            ) from exc
        if missing:
            raise ServiceError(f"MinIO 缺少存储桶 {'、'.join(missing)}。", 503)
        return f"存储桶可访问 · {'、'.join(buckets)}"

    def publish(self, document_id: str, path: Path, original_path: str) -> Asset:
        if path.stat().st_size > 25 * 1024 * 1024:
            raise ServiceError("单张图片超过 25 MiB。")
        try:
            with Image.open(path) as image:
                image.verify()
                extension, media_type = FORMATS[image.format]
        except (OSError, KeyError, Image.DecompressionBombError) as exc:
            raise ServiceError("解析结果中的图片格式无效，仅发布 PNG/JPEG/WebP/GIF。") from exc
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        key = f"{document_id}/{digest}.{extension}"
        if self.client:
            try:
                self.client.fput_object(
                    self.settings.minio_bucket,
                    key,
                    str(path),
                    content_type=media_type,
                )
            except Exception as exc:
                raise ServiceError(
                    f"MinIO 图片上传失败（{self.settings.minio_endpoint}）。"
                    "请在「连接与配置」准备本机 MinIO，或检查已有服务的凭证和图片桶写权限。",
                    503,
                ) from exc
            # Verify public-read policy anonymously using the server-reachable endpoint.
            scheme = "https" if self.settings.minio_secure else "http"
            check_url = (
                f"{scheme}://{self.settings.minio_endpoint}/"
                f"{self.settings.minio_bucket}/{quote(key, safe='/')}"
            )
            try:
                with httpx.Client(timeout=10, trust_env=False) as client:
                    response = client.head(check_url)
                    response.raise_for_status()
            except httpx.HTTPError as exc:
                raise ServiceError(
                    "MinIO 图片已上传，匿名读取失败。请检查图片桶的公开读取权限。"
                ) from exc
            base = self.settings.minio_public_base_url
        else:
            target = self.settings.data_dir / "public" / key
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)
            base = f"{self.settings.public_base_url.rstrip('/')}/assets"
        return Asset(
            asset_id=digest,
            original_path=original_path,
            object_key=key,
            url=f"{base.rstrip('/')}/{quote(key, safe='/')}",
            media_type=media_type,
            sha256=digest,
            size_bytes=path.stat().st_size,
        )

    def publish_markdown(self, document_id: str, path: Path) -> MarkdownObject | None:
        bucket = self.settings.minio_markdown_bucket
        if not self.client or not bucket:
            return None
        key = f"{document_id}/document.md"
        try:
            self.client.fput_object(
                bucket, key, str(path), content_type="text/plain; charset=utf-8"
            )
        except Exception as exc:
            raise ServiceError(
                "MinIO Markdown 上传失败，请检查私有 Markdown 桶和写入权限。"
            ) from exc
        return MarkdownObject(bucket=bucket, object_key=key, endpoint=self.settings.minio_endpoint)

    def markdown_link(self, artifact: MarkdownObject) -> PublishedLink:
        settings = self.settings
        if (
            not self.client
            or settings.minio_endpoint != artifact.endpoint
            or settings.minio_markdown_bucket != artifact.bucket
        ):
            raise ServiceError("请恢复发布此 Markdown 时使用的 MinIO 配置。", 409)
        public = urlsplit(settings.minio_public_base_url)
        expires = 15 * 60
        try:
            signer = Minio(
                public.netloc,
                access_key=settings.minio_access_key.get_secret_value(),
                secret_key=settings.minio_secret_key.get_secret_value(),
                secure=public.scheme == "https",
                region=settings.minio_region,
            )
            url = signer.presigned_get_object(
                artifact.bucket, artifact.object_key, expires=timedelta(seconds=expires)
            )
        except Exception as exc:
            raise ServiceError("MinIO Markdown 链接生成失败，请检查公开地址与访问凭证。") from exc
        return PublishedLink(url=url, expires_in=expires)


def initialize_buckets(settings: Settings, client: Minio):
    """Grant anonymous reads to the image bucket and create a separate Markdown bucket."""
    bucket = settings.minio_bucket
    policy = {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Effect": "Allow",
                "Principal": {"AWS": ["*"]},
                "Action": ["s3:GetObject"],
                "Resource": [f"arn:aws:s3:::{bucket}/*"],
            }
        ],
    }
    try:
        if not client.bucket_exists(bucket):
            client.make_bucket(bucket)
        client.set_bucket_policy(bucket, json.dumps(policy))
        text_bucket = settings.minio_markdown_bucket
        if text_bucket and not client.bucket_exists(text_bucket):
            client.make_bucket(text_bucket)
    except Exception as exc:
        raise ServiceError("MinIO 存储桶准备失败，请检查凭证和创建桶的权限。", 503) from exc


def bootstrap():
    settings = Settings()
    if settings.storage_backend == "local":
        (settings.data_dir / "public").mkdir(parents=True, exist_ok=True)
        print("Local image directory is ready.")
        return
    initialize_buckets(settings, minio_client(settings))
    print(f"Image bucket {settings.minio_bucket} is ready for anonymous object reads.")


if __name__ == "__main__":
    bootstrap()
