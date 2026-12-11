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


def test_mineru_probe_prepares_the_managed_parser_when_requested(settings, monkeypatch, mineru_zip):
    app = create_app(settings)
    prepare = Mock()
    monkeypatch.setattr(ServiceSupervisor, "_mineru", prepare)

    with local_client(app) as client:
        assert client.put("/api/v1/services", json={"managed": ["mineru"]}).status_code == 200
        assert app.state.pipeline.settings.mineru_command == str(mineru_binary(settings))
        prepare.assert_not_called()

        def parse(_source, archive):
            prepare.assert_called_once()
            archive.write_bytes(mineru_zip)

        monkeypatch.setattr(app.state.pipeline.parser, "_cli", parse)
        probe = client.post("/api/v1/examples/mineru")
        assert probe.status_code == 200, probe.text
        assert probe.json()["tier"] == "flash"
        assert client.get("/api/v1/services").json()["services"]["mineru"]["status"] == "ready"


def test_minio_readiness_starts_compose_then_initializes_buckets(settings, monkeypatch):
    settings.compose_file = settings.data_dir / "compose.yaml"
    settings.compose_file.write_text("services: {}")
    local = ServiceOptions(managed=["minio"]).resolve(settings)
    supervisor = ServiceSupervisor(local, settings, ["minio"])
    calls = []
    running = False
    credential_check = Mock()

    def run(args, _timeout, _error, **_options):
        nonlocal running
        calls.append(args)
        if args[1] == "compose":
            running = True

    def health(_request):
        return httpx.Response(200 if running else 503)

    client = httpx.Client(transport=httpx.MockTransport(health))
    monkeypatch.setattr("multiparserag.services.httpx.Client", lambda **_: client)
    monkeypatch.setattr(supervisor, "_run", run)
    monkeypatch.setattr(supervisor, "_docker_binary", lambda: "docker")
    monkeypatch.setattr("multiparserag.services.initialize_buckets", credential_check)
    supervisor.ensure("minio")
    assert calls[0] == ["docker", "info", "--format", "{{.ServerVersion}}"]
    assert calls[1] == ["docker", "compose", "-f", str(settings.compose_file), "up", "-d", "minio"]
    credential_check.assert_called_once()
