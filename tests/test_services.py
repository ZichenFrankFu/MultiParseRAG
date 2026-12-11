import json
from pathlib import Path
from unittest.mock import Mock

import httpx
from fastapi.testclient import TestClient

from multiparserag.main import create_app
from multiparserag.service_config import (
    LOCAL_MINIO_ENDPOINT,
    SERVICE_NAMES,
    ServiceOptions,
    mineru_binary,
)
from multiparserag.services import ServiceSupervisor


def local_client(app):
    return TestClient(app, base_url="http://localhost:8080", client=("127.0.0.1", 50000))


def test_service_options_persist_without_disclosing_credentials_or_starting_services(
    settings, monkeypatch
):
    settings.milvus_dataset_ids = ""
    ensure = Mock()
    monkeypatch.setattr(ServiceSupervisor, "ensure", ensure)
    body = {"managed": list(SERVICE_NAMES), "embedding_api_key": "embedding-secret-value"}
    with local_client(create_app(settings)) as client:
        assert client.get("/api/v1/services").json()["editable"]
        response = client.put("/api/v1/services", json=body)
        assert response.status_code == 200, response.text
        assert "embedding-secret-value" not in response.text
        profile = response.json()["effective"]
        assert profile["mineru_mode"] == "cli"
        assert profile["minio_markdown_bucket"] == "multiparserag-markdown"
        assert profile["minio_endpoint"] == LOCAL_MINIO_ENDPOINT
        assert profile["embedding_dimension"] == 1024
        status = client.get("/api/v1/status").json()
        assert status["dataset_ids"] == ["papers"]

    restarted = create_app(settings)
    with local_client(restarted) as client:
        data = client.get("/api/v1/services").json()
        assert data["effective"]["managed"] == list(SERVICE_NAMES)
        assert all(item["status"] == "idle" for item in data["services"].values())
        assert client.put("/api/v1/services", json={"managed": []}).status_code == 200
        assert restarted.state.pipeline.settings.embedding_api_key.get_secret_value() == (
            "embedding-secret-value"
        )
    ensure.assert_not_called()


def test_service_configuration_rejects_cross_origin_and_invalid_settings(settings):
    app = create_app(settings)
    with local_client(app) as client:
        url = "/api/v1/services"
        assert client.put(url, headers={"Origin": "https://other.test"}, json={}).status_code == 403
        assert client.put(url, headers={"Host": "other.test"}, json={}).status_code == 403
        assert client.put(url, json={"minio_endpoint": "https://bad"}).status_code == 422
        assert not (settings.data_dir / "service-settings.json").exists()
        assert client.get(url).json()["effective"]["minio_endpoint"] == settings.minio_endpoint


def test_legacy_profile_starts_using_managed_services_without_running_a_sample(
    settings, monkeypatch
):
    settings.manage_local_services = True
    (settings.data_dir / "service-settings.json").write_text(
        '{"managed": [], "mineru_mode": "http", "embedding_model": ""}', encoding="utf-8"
    )
    app = create_app(settings)
    prepare = Mock()
    monkeypatch.setattr(ServiceSupervisor, "_mineru", prepare)
    monkeypatch.setattr(app.state.pipeline.parser, "check_ready", lambda: "MinerU CLI 已就绪")

    with local_client(app) as client:
        config = client.get("/api/v1/services").json()
        assert config["effective"]["managed"] == list(SERVICE_NAMES)
        assert config["effective"]["mineru_protocol"] == "3.1"
        assert Path(config["runtime_dir"]) == settings.compose_file.parent / ".runtime"
        assert app.state.pipeline.settings.mineru_command == str(mineru_binary(settings))
        prepare.assert_not_called()
        probe = client.post("/api/v1/services/mineru/prepare")
        assert probe.status_code == 200, probe.text
        prepare.assert_called_once()
        assert probe.json()["status"] == "ready"
        assert client.get("/api/v1/documents").json() == {"items": []}
        assert client.get("/api/v1/services").json()["services"]["mineru"]["status"] == "ready"


def test_minio_downloads_restores_and_repairs_project_image_cache(settings, monkeypatch):
    settings.compose_file = settings.data_dir / "compose.yaml"
    settings.compose_file.write_text("services: {}")
    local = ServiceOptions(managed=["minio"]).resolve(settings)
    supervisor = ServiceSupervisor(local, settings, ["minio"])
    calls = []
    running = False
    installed = False
    image = "multiparserag-minio:RELEASE.test"
    image_id = "sha256:" + "a" * 64
    credential_check = Mock()

    def run(args, _timeout, _error, **_options):
        nonlocal running, installed
        calls.append(args)
        if args[1] == "version":
            return "linux-amd64"
        if "config" in args:
            return json.dumps({"services": {"minio": {"image": image, "build": {"context": "."}}}})
        if args[1:3] == ["image", "inspect"]:
            return image_id if installed else ""
        if args[-2:] == ["build", "minio"]:
            installed = True
        if args[1:3] == ["image", "save"]:
            Path(args[4]).write_bytes(b"docker-archive")
        if args[1:3] == ["image", "load"]:
            installed = True
        if "up" in args:
            assert installed and "--no-build" in args and "--pull" in args and "never" in args
            running = True

    def health(_request):
        return httpx.Response(200 if running else 503)

    client = httpx.Client
    monkeypatch.setattr(
        "multiparserag.services.httpx.Client",
        lambda **_: client(transport=httpx.MockTransport(health)),
    )
    monkeypatch.setattr(supervisor, "_run", run)
    monkeypatch.setattr(supervisor, "_docker_binary", lambda: "docker")
    monkeypatch.setattr("multiparserag.services.initialize_buckets", credential_check)
    supervisor.ensure("minio")
    assert calls[0] == ["docker", "info", "--format", "{{.ServerVersion}}"]
    credential_check.assert_called_once()
    archive = supervisor.archives["minio"][0]
    assert archive.parent == settings.compose_file.parent / ".runtime" / "images"
    assert archive.read_bytes() == b"docker-archive"

    calls.clear()
    running = installed = False
    supervisor.ensure("minio")
    assert any(command[1:3] == ["image", "load"] for command in calls)
    assert not any(command[-2:] == ["build", "minio"] for command in calls)

    calls.clear()
    archive.unlink()
    supervisor.ensure("minio")
    assert any(command[-2:] == ["build", "minio"] for command in calls)
    assert archive.is_file()
