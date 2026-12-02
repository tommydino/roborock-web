"""Small local web app for controlling a Roborock vacuum.

    python server.py            # real robot (sign in from the browser)
    python server.py --demo     # simulated Qrevo S, no account needed
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import ipaddress
import json
import logging
import os
import secrets
import shutil
import subprocess
import sys
import threading
import time
import webbrowser
from urllib.parse import urlsplit
from contextlib import asynccontextmanager
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import Body, FastAPI, HTTPException, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from roborock.exceptions import RoborockException

from ai import register_ai_routes

ROOT = Path(__file__).parent
STATIC = ROOT / "static"
BUNDLE = STATIC / "dist" / "main.js"  # built from web/*.ts by `npm run build`
BOOT = secrets.token_hex(8)
_RESTARTABLE = False
_fingerprint: tuple[float, str] | None = None


def _allowed_host(host: str) -> bool:
    host = host.lower().rstrip(".")
    if host == "localhost" or host.endswith(".localhost") or host.endswith(".local"):
        return True
    if host in {h.strip().lower() for h in os.environ.get("ROBOROCK_WEB_HOSTS", "").split(",") if h.strip()}:
        return True
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def _request_host(value: str) -> str | None:
    if not value or any(char in value for char in ("@", "/", "\\", " ", "\t")):
        return None
    try:
        return urlsplit(f"http://{value}").hostname
    except ValueError:
        return None


def _same_origin(request: Request, origin: str) -> bool:
    try:
        parsed = urlsplit(origin)
        origin_host = parsed.hostname
        return (
            parsed.scheme == request.url.scheme
            and origin_host is not None
            and origin_host.lower().rstrip(".") == request.url.hostname.lower().rstrip(".")
            and (parsed.port or (443 if parsed.scheme == "https" else 80))
            == (request.url.port or (443 if request.url.scheme == "https" else 80))
        )
    except ValueError:
        return False


def secure_data_dir(path: Path) -> None:
    """Restrict existing and future app data, including the robot's local key."""
    path.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        return
    try:
        os.chmod(path, 0o700)
        for item in path.iterdir():
            if item.is_file() and not item.is_symlink():
                os.chmod(item, 0o600)
    except OSError as err:
        logging.getLogger(__name__).warning("Could not restrict app data permissions: %s", err)


def persistent_data_dir(root: Path) -> Path:
    """Use a per-user data folder so replacing the downloaded app keeps sign-in."""
    configured = os.environ.get("ROBOROCK_WEB_DATA_DIR")
    if configured:
        data_dir = Path(configured).expanduser()
    elif sys.platform == "darwin":
        data_dir = Path.home() / "Library" / "Application Support" / "Roborock Web" / "data"
    elif os.name == "nt":
        data_dir = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / "Roborock Web" / "data"
    else:
        data_home = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share")).expanduser()
        data_dir = data_home / "roborock-web" / "data"

    legacy_dirs = [root / "data"]
    # ZIP downloads are often unpacked into a new sibling directory. Import
    # state from earlier Roborock Web copies once, without replacing newer data.
    parents = {root.parent, Path.home() / "Downloads"}
    for parent in parents:
        try:
            legacy_dirs.extend(
                child / "data"
                for child in parent.iterdir()
                if child.is_dir() and child.name.casefold().startswith(("roborock-web", "roborock web"))
            )
        except OSError:
            continue

    secure_data_dir(data_dir)
    session_file = data_dir / "session.json"
    if not session_file.exists():
        target = data_dir.resolve()
        candidates: list[Path] = []
        seen: set[Path] = set()
        for path in legacy_dirs:
            source = path.resolve()
            if source == target or source in seen or not path.is_dir():
                continue
            seen.add(source)
            candidates.append(path)
        session_sources = [path for path in candidates if (path / "session.json").is_file()]
        session_sources.sort(key=lambda path: (path / "session.json").stat().st_mtime, reverse=True)
        source = next((path for path in candidates if path == root / "data" and (path / "session.json").is_file()), None)
        if source is None:
            source = session_sources[0] if session_sources else next((p for p in candidates if p == root / "data"), None)
        if source is not None:
            for item in source.iterdir():
                destination = data_dir / item.name
                if destination.exists():
                    continue
                try:
                    if item.is_dir():
                        shutil.copytree(item, destination)
                    else:
                        shutil.copy2(item, destination)
                except OSError as err:
                    logging.getLogger(__name__).warning("Could not migrate app data from %s: %s", source, err)

    secure_data_dir(data_dir)
    return data_dir


def code_fingerprint(max_age: float = 5.0) -> str:
    """Hash Python sources, caching repeated status checks briefly."""
    global _fingerprint
    now = time.monotonic()
    if _fingerprint is None or now - _fingerprint[0] >= max_age:
        h = hashlib.sha1()
        for f in sorted(ROOT.glob("*.py")):
            h.update(f.read_bytes())
        _fingerprint = (now, h.hexdigest())
    return _fingerprint[1]


def ui_outdated() -> bool:
    """True when the TypeScript sources changed after the last build."""
    if not BUNDLE.exists():
        return True
    newest = max((f.stat().st_mtime for f in (ROOT / "web").rglob("*.ts")), default=0.0)
    return newest > BUNDLE.stat().st_mtime


def create_app(demo: bool, data_dir: Path | None = None) -> FastAPI:
    started_with = code_fingerprint(max_age=0)
    if demo:
        from demo import DemoService

        service: Any = DemoService()
    else:
        from robot import RoborockService

        service = RoborockService(data_dir or persistent_data_dir(ROOT))

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        await service.start()
        yield
        await service.stop()

    app = FastAPI(title="Roborock", lifespan=lifespan, docs_url=None, redoc_url=None)
    # Mostly for opening it from another device: the script and map data shrink to about a third.
    app.add_middleware(GZipMiddleware, minimum_size=2048, compresslevel=5)

    @app.middleware("http")
    async def same_site_only(request: Request, call_next):
        host = _request_host(request.headers.get("host", ""))
        if not host or not _allowed_host(host):
            return JSONResponse({"detail": "Unknown host name"}, status_code=403)
        origin = request.headers.get("origin")
        if origin and request.method not in ("GET", "HEAD", "OPTIONS") and not _same_origin(request, origin):
            return JSONResponse({"detail": "Cross-site request refused"}, status_code=403)
        return await call_next(request)

    @app.middleware("http")
    async def revalidate_static(request: Request, call_next):
        # Always re-check UI files so a normal reload picks up changes.
        response = await call_next(request)
        if request.url.path.startswith("/static/"):
            response.headers["Cache-Control"] = "no-cache"
        return response

    @app.exception_handler(RoborockException)
    async def roborock_error(_req: Request, exc: RoborockException):
        return JSONResponse({"detail": str(exc) or type(exc).__name__}, status_code=502)

    @app.exception_handler(ValueError)
    async def value_error(_req: Request, exc: ValueError):
        return JSONResponse({"detail": str(exc)}, status_code=400)

    async def ctrl(duid: str):
        try:
            return await service.controller(duid)
        except KeyError:
            raise HTTPException(404, "Robot not found") from None

    register_ai_routes(app, ctrl)
    register_restart_routes(app, service)

    @app.get("/api/auth")
    async def auth():
        # The UI files are always served fresh, but Python changes need a restart
        # and TypeScript changes need a rebuild (start.command does both).
        outdated = code_fingerprint() != started_with or ui_outdated()
        return {**service.auth_state(), "restart_needed": outdated, "boot": BOOT}

    @app.post("/api/auth/code")
    async def request_code(email: str = Body(..., embed=True), send: bool = Body(True, embed=True)):
        await service.request_code(email, send)
        return service.auth_state()

    @app.post("/api/auth/login")
    async def login(code: str = Body(..., embed=True)):
        await service.login(code)
        return service.auth_state()

    @app.post("/api/reconnect")
    async def reconnect():
        await service.reconnect()
        return service.auth_state()

    @app.post("/api/auth/logout")
    async def logout():
        await service.logout()
        return service.auth_state()

    @app.get("/api/devices")
    async def devices():
        return await service.devices()

    @app.get("/api/devices/{duid}/status")
    async def status(duid: str):
        return await (await ctrl(duid)).status()

    @app.get("/api/devices/{duid}/map")
    async def map_(duid: str, since: str | None = None, img: str | None = None):
        return await (await ctrl(duid)).map(since, img)

    @app.get("/api/devices/{duid}/obstacle-photo")
    async def obstacle_photo(duid: str, photo_id: str):
        try:
            content, media_type, bbox = await (await ctrl(duid)).obstacle_photo(photo_id)
        except ValueError as err:
            raise HTTPException(404, str(err)) from err
        headers = {"Cache-Control": "private, max-age=300"}
        if bbox:
            headers["X-Obstacle-BBox"] = json.dumps(bbox, separators=(",", ":"))
        return Response(content, media_type=media_type, headers=headers)

    @app.post("/api/devices/{duid}/obstacle-ignore")
    async def obstacle_ignore(duid: str, body: dict[str, Any] = Body(...)):
        try:
            return await (await ctrl(duid)).ignore_obstacle(body.get("photo_ids", []))
        except ValueError as err:
            raise HTTPException(400, str(err)) from err

    @app.get("/api/devices/{duid}/settings")
    async def settings(duid: str):
        return await (await ctrl(duid)).settings()

    @app.get("/api/devices/{duid}/estimates")
    async def estimates(duid: str):
        return await (await ctrl(duid)).estimates()

    @app.get("/api/devices/{duid}/freshness")
    async def freshness(duid: str):
        return await (await ctrl(duid)).freshness()

    @app.get("/api/devices/{duid}/runs")
    async def runs(duid: str):
        return await (await ctrl(duid)).runs()

    @app.get("/api/devices/{duid}/history-backup")
    async def history_backup(duid: str):
        data = (await ctrl(duid)).history.export_backup()
        return JSONResponse(
            data,
            headers={"Content-Disposition": 'attachment; filename="roborock-history-backup.json"'},
        )

    @app.post("/api/devices/{duid}/history-backup")
    async def restore_history_backup(duid: str, body: dict[str, Any] = Body(...)):
        try:
            (await ctrl(duid)).history.import_backup(body)
        except (TypeError, ValueError) as err:
            raise HTTPException(400, str(err)) from err
        return {"ok": True}

    @app.get("/api/devices/{duid}/runs/{run_id}")
    async def run_detail(duid: str, run_id: str, cached: bool = False):
        controller = await ctrl(duid)
        detail = controller.history.detail(run_id) if cached and not demo else await controller.run_detail(run_id)
        if detail is None:
            raise HTTPException(404, "Cleaning run not found")
        if not demo:
            detail["needs_timeline"] = controller.needs_timeline(run_id)
        return detail

    @app.get("/api/devices/{duid}/runs/{run_id}/diagnostics")
    async def run_diagnostics(duid: str, run_id: str):
        data = await (await ctrl(duid)).run_diagnostics(run_id)
        return JSONResponse(
            data,
            headers={"Content-Disposition": f'attachment; filename="roborock-run-{run_id}-source.json"'},
        )

    @app.delete("/api/devices/{duid}/runs/{run_id}", status_code=204)
    async def delete_run(duid: str, run_id: str):
        await (await ctrl(duid)).delete_run(run_id)

    @app.get("/api/devices/{duid}/suspects")
    async def suspects(duid: str):
        return await (await ctrl(duid)).suspects()

    @app.post("/api/devices/{duid}/suspects/name")
    async def name_suspect(duid: str, x: int = Body(...), y: int = Body(...), name: str = Body("")):
        return await (await ctrl(duid)).name_suspect(x, y, name)

    @app.post("/api/devices/{duid}/action")
    async def action(duid: str, body: dict[str, Any] = Body(...)):
        name = body.pop("action", None)
        if not name:
            raise HTTPException(400, "Missing action")
        return await (await ctrl(duid)).action(name, body)

    @app.get("/")
    async def index():
        if not BUNDLE.exists():
            return HTMLResponse(
                "<p style='font:16px system-ui;margin:40px'>The interface isn't built yet. Start the app with "
                "<code>start.command</code>, or run <code>npm install</code> and <code>npm run build</code>.</p>",
                status_code=503,
            )
        return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-store"})

    app.mount("/static", StaticFiles(directory=STATIC), name="static")
    return app


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--demo", action="store_true", help="run with a simulated robot")
    parser.add_argument("--host", default="127.0.0.1", help="use 0.0.0.0 to open it from your phone on the LAN")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true", help="don't open the browser on start")
    parser.add_argument("--debug", action="store_true")
    args = parser.parse_args()
    global _RESTARTABLE
    _RESTARTABLE = True
    logging.basicConfig(level=logging.DEBUG if args.debug else logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    if os.name != "nt":
        os.umask(0o077)
    data_dir = None if args.demo else persistent_data_dir(ROOT)
    if not args.demo:
        # Keep a small diagnostic log alongside persistent local app data.
        log_file = RotatingFileHandler(data_dir / "app.log", maxBytes=1_000_000, backupCount=2)
        log_file.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
        logging.getLogger().addHandler(log_file)
    url = f"http://localhost:{args.port}"
    print(f"\n  Roborock is running at {url}" + ("  (demo mode)" if args.demo else "") + "\n  Press Ctrl+C to stop.\n")
    if not args.no_browser:
        threading.Timer(1.2, webbrowser.open, [url]).start()
    uvicorn.run(create_app(args.demo, data_dir), host=args.host, port=args.port, log_level="warning")


def _is_loopback(addr: str | None) -> bool:
    try:
        ip = ipaddress.ip_address((addr or "").split("%", 1)[0])
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return ip.is_loopback


def _npm() -> str | None:
    found = shutil.which("npm")
    if found:
        return found
    return next((p for p in ("/opt/homebrew/bin/npm", "/usr/local/bin/npm") if os.access(p, os.X_OK)), None)


def build_ui() -> bool:
    """Build the interface before restarting, if Node.js is available."""
    npm = _npm()
    if not npm:
        return False
    env = {**os.environ, "PATH": f"{Path(npm).parent}{os.pathsep}{os.environ.get('PATH', '')}"}
    if not (ROOT / "node_modules").is_dir():
        subprocess.run([npm, "ci", "--silent"], cwd=ROOT, env=env, check=True, capture_output=True, timeout=600)
    subprocess.run([npm, "run", "--silent", "build"], cwd=ROOT, env=env, check=True, capture_output=True, timeout=180)
    return True


def restart_process() -> None:
    args = [str(Path(__file__).resolve()), *sys.argv[1:]]
    if "--no-browser" not in args:
        args.append("--no-browser")
    for handler in logging.getLogger().handlers:
        handler.flush()
    sys.stdout.flush()
    sys.stderr.flush()
    os.execv(sys.executable, [sys.executable, *args])


def register_restart_routes(app: FastAPI, service: Any) -> None:
    pending: dict[str, Any] = {"busy": False, "task": None}

    async def restart_soon() -> None:
        await asyncio.sleep(0.4)
        try:
            await asyncio.wait_for(service.stop(), 10)
        except Exception as err:
            logging.getLogger(__name__).warning("Stopping before restart failed: %s", err)
        restart_process()

    @app.post("/api/restart")
    async def restart(request: Request):
        if not _is_loopback(request.client.host if request.client else None):
            raise HTTPException(403, "Restart it on the computer it runs on.")
        if not _RESTARTABLE:
            raise HTTPException(409, "This server cannot restart itself. Start it again by hand.")
        if pending["busy"]:
            raise HTTPException(409, "Already restarting.")
        pending["busy"] = True
        try:
            built = await asyncio.to_thread(build_ui)
            if not built and ui_outdated():
                raise HTTPException(409, "Node.js is needed to build the updated interface. Start it again by hand.")
        except HTTPException:
            pending["busy"] = False
            raise
        except (OSError, subprocess.SubprocessError) as err:
            pending["busy"] = False
            logging.getLogger(__name__).warning("Building the interface failed: %s", err)
            raise HTTPException(500, "Building the interface failed. Run npm run build to see why.") from None
        pending["task"] = asyncio.create_task(restart_soon())
        return {"ok": True, "built": built, "boot": BOOT}


if __name__ == "__main__":
    main()
