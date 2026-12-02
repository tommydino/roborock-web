import os

from fastapi.testclient import TestClient

from server import create_app, secure_data_dir


def test_rejects_unknown_hosts_and_cross_site_posts():
    with TestClient(create_app(demo=True), base_url="http://localhost") as client:
        assert client.get("/api/auth").status_code == 200
        assert client.get("/api/auth", headers={"host": "attacker.example"}).status_code == 403
        assert client.post("/api/auth/logout", headers={"origin": "http://attacker.example"}).status_code == 403
        assert client.post("/api/auth/logout", headers={"origin": "http://localhost:9999"}).status_code == 403
        assert client.post("/api/auth/logout", headers={"origin": "http://localhost"}).status_code == 200


def test_app_data_permissions_are_private(tmp_path):
    if os.name == "nt":
        return
    data_dir = tmp_path / "data"
    data_dir.mkdir(mode=0o755)
    cache = data_dir / "cache.pkl"
    cache.write_text("test")
    cache.chmod(0o644)
    secure_data_dir(data_dir)
    assert data_dir.stat().st_mode & 0o777 == 0o700
    assert cache.stat().st_mode & 0o777 == 0o600
