import unittest
from unittest.mock import patch

from fastapi import HTTPException, Request

import server


def request_from(client: str) -> Request:
    return Request({
        "type": "http", "method": "POST", "scheme": "http", "path": "/api/restart",
        "query_string": b"", "headers": [(b"host", b"localhost:8765")],
        "server": ("localhost", 8765), "client": (client, 12345),
    })


class RestartTest(unittest.IsolatedAsyncioTestCase):
    async def test_only_local_program_can_restart(self):
        app = server.create_app(demo=True)
        restart = next(route.endpoint for route in app.routes if getattr(route, "path", None) == "/api/restart")
        with patch.object(server, "_RESTARTABLE", True):
            with self.assertRaises(HTTPException) as error:
                await restart(request_from("192.168.1.20"))
            self.assertEqual(error.exception.status_code, 403)
        with patch.object(server, "_RESTARTABLE", False):
            with self.assertRaises(HTTPException) as error:
                await restart(request_from("127.0.0.1"))
            self.assertEqual(error.exception.status_code, 409)

    async def test_failed_build_does_not_schedule_restart(self):
        app = server.create_app(demo=True)
        restart = next(route.endpoint for route in app.routes if getattr(route, "path", None) == "/api/restart")
        with patch.object(server, "_RESTARTABLE", True), patch.object(server, "build_ui", side_effect=OSError("build failed")):
            for _ in range(2):
                with self.assertRaises(HTTPException) as error:
                    await restart(request_from("127.0.0.1"))
                self.assertEqual(error.exception.status_code, 500)


if __name__ == "__main__":
    unittest.main()
