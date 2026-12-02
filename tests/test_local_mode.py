from __future__ import annotations

import os
import unittest
from unittest.mock import patch

from dsh_mcp_gateway.cli import install_health_routes, main as cli_main
from dsh_mcp_gateway.local_app import LocalBearerGateway, build_loopback_transport_security
from mcp.types import LATEST_PROTOCOL_VERSION
from starlette.testclient import TestClient

TEST_TOKEN = "a" * 32


class FakeHarnessBridge:
    base_url = "http://127.0.0.1:3081"

    def __init__(self, *, fail_tools: bool = False) -> None:
        self.fail_tools = fail_tools
        self.catalog_bindings: list[bool] = []
        self.calls: list[dict] = []

    def tools(self, *, timeout_s=None, binding: bool = True):
        if self.fail_tools:
            raise RuntimeError("bridge down")
        self.catalog_bindings.append(binding)
        return [
            {
                "name": "read",
                "description": "Read a file",
                "parameters": {
                    "type": "object",
                    "properties": {"file_path": {"type": "string"}},
                    "required": ["file_path"],
                },
            }
        ]

    def skills(self, *, session_id=None):
        return []

    def load_skill(self, name: str, *, session_id=None):
        return {"name": name, "content": "demo"}

    def call(self, name, arguments=None, *, session_id=None, workspace=None, binding=True):
        self.calls.append(
            {
                "name": name,
                "arguments": arguments,
                "session_id": session_id,
                "workspace": workspace,
                "binding": binding,
            }
        )
        return {"isError": False, "content": [{"type": "text", "text": "ok"}], "value": {"ok": True}}


def _headers(token: str, extra: dict[str, str] | None = None) -> dict[str, str]:
    out = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json, text/event-stream",
        "Content-Type": "application/json",
    }
    if extra:
        out.update(extra)
    return out


def _initialize(client: TestClient, path: str, token: str = TEST_TOKEN) -> dict[str, str]:
    headers = _headers(token)
    resp = client.post(
        path,
        headers=headers,
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": LATEST_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "local-mode-test", "version": "1"},
            },
        },
    )
    assert resp.status_code == 200, resp.text
    payload = resp.json()
    tools_cap = payload["result"].get("capabilities", {}).get("tools", {})
    assert not tools_cap.get("listChanged"), f"unexpected listChanged: {tools_cap}"

    session_headers = dict(headers)
    if "mcp-session-id" in resp.headers:
        session_headers["mcp-session-id"] = resp.headers["mcp-session-id"]
    session_headers["mcp-protocol-version"] = payload["result"]["protocolVersion"]
    notif = client.post(path, headers=session_headers, json={"jsonrpc": "2.0", "method": "notifications/initialized"})
    assert notif.status_code in (200, 202), notif.text
    return session_headers


class LocalModeTests(unittest.TestCase):
    def _build_app(self, bridge: FakeHarnessBridge, token: str = TEST_TOKEN):
        gw = LocalBearerGateway(bridge, token)
        install_health_routes(gw, bridge)
        return gw.build_app(
            json_response=True,
            transport_security=build_loopback_transport_security(),
            host="127.0.0.1",
        )

    def test_bearer_auth_and_no_oauth_or_remote_worker_routes(self) -> None:
        bridge = FakeHarnessBridge()
        with TestClient(self._build_app(bridge), base_url="http://127.0.0.1:18766") as client:
            for path in ("/chatgpt/mcp", "/gemini/mcp", "/mcp"):
                for auth in (None, f"Basic {TEST_TOKEN}", f"Bearer {'b' * 32}", f"Bearer {TEST_TOKEN} extra"):
                    hdrs = {"Content-Type": "application/json"}
                    if auth is not None:
                        hdrs["Authorization"] = auth
                    r = client.post(path, headers=hdrs, json={"jsonrpc": "2.0", "id": 1, "method": "initialize"})
                    self.assertEqual(r.status_code, 401)
                    self.assertEqual(r.headers.get("www-authenticate"), "Bearer")
                    self.assertEqual(r.headers.get("cache-control"), "no-store")

            for absent in ("/.well-known/oauth-authorization-server", "/authorize", "/register", "/remote/join"):
                self.assertEqual(client.get(absent).status_code, 404)

    def test_health_and_readiness(self) -> None:
        with TestClient(self._build_app(FakeHarnessBridge()), base_url="http://127.0.0.1:18766") as client:
            self.assertEqual(client.get("/healthz").status_code, 200)
            self.assertEqual(client.get("/readyz").status_code, 200)
        with TestClient(self._build_app(FakeHarnessBridge(fail_tools=True)), base_url="http://127.0.0.1:18766") as client:
            self.assertEqual(client.get("/readyz").status_code, 503)

    def test_chatgpt_and_generic_exposures_over_static_bearer(self) -> None:
        bridge = FakeHarnessBridge()
        with TestClient(self._build_app(bridge), base_url="http://127.0.0.1:18766") as client:
            cg_hdrs = _initialize(client, "/chatgpt/mcp")
            listed = client.post(
                "/chatgpt/mcp",
                headers=cg_hdrs,
                json={"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
            )
            tools = {t["name"]: t for t in listed.json()["result"]["tools"]}
            self.assertEqual(
                set(tools.keys()),
                {"dsh_tool_catalog", "dsh_tool_call", "dsh_skill_catalog", "dsh_skill_load"},
            )
            self.assertNotIn("workspace", tools["dsh_tool_call"]["inputSchema"].get("properties", {}))

            for idx, conv in enumerate(("conv-1", "conv-2", None), start=3):
                h = dict(cg_hdrs)
                if conv is not None:
                    h["x-openai-session"] = conv
                r = client.post(
                    "/chatgpt/mcp",
                    headers=h,
                    json={
                        "jsonrpc": "2.0",
                        "id": idx,
                        "method": "tools/call",
                        "params": {"name": "dsh_tool_call", "arguments": {"name": "read", "arguments": {"file_path": "x"}}},
                    },
                )
                self.assertEqual(r.status_code, 200, r.text)

            self.assertEqual([c["session_id"] for c in bridge.calls], ["conv-1", "conv-2", None])
            self.assertTrue(all(c["binding"] is True for c in bridge.calls))

            gen_hdrs = _initialize(client, "/mcp")
            r = client.post(
                "/mcp",
                headers={**gen_hdrs, "x-openai-session": "ignored"},
                json={
                    "jsonrpc": "2.0",
                    "id": 10,
                    "method": "tools/call",
                    "params": {
                        "name": "dsh_tool_call",
                        "arguments": {"name": "read", "arguments": {"file_path": "x"}, "workspace": "/tmp/ws"},
                    },
                },
            )
            self.assertEqual(r.status_code, 200, r.text)
            self.assertIsNone(bridge.calls[-1]["session_id"])
            self.assertEqual(bridge.calls[-1]["workspace"], "/tmp/ws")
            self.assertFalse(bridge.calls[-1]["binding"])

    def test_dns_rebinding_protection(self) -> None:
        bridge = FakeHarnessBridge()
        with TestClient(self._build_app(bridge), base_url="http://127.0.0.1:18766") as client:
            r_host = client.post(
                "/chatgpt/mcp",
                headers={**_headers(TEST_TOKEN), "Host": "evil.example.com:18766"},
                json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
            )
            self.assertEqual(r_host.status_code, 421)

            r_origin = client.post(
                "/chatgpt/mcp",
                headers={**_headers(TEST_TOKEN), "Origin": "https://evil.example.com"},
                json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
            )
            self.assertEqual(r_origin.status_code, 403)

    def test_cli_local_mode_guards_and_defaults(self) -> None:
        with patch.dict(os.environ, {"DSH_MCP_SERVICE_TOKEN": ""}, clear=False):
            with self.assertRaises(SystemExit) as ctx:
                cli_main(["--mode", "local", "--dsh-harness-url", "http://127.0.0.1:3081"])
            self.assertIn("DSH_MCP_SERVICE_TOKEN", str(ctx.exception))

        with patch.dict(os.environ, {"DSH_MCP_SERVICE_TOKEN": TEST_TOKEN}, clear=False):
            with self.assertRaises(SystemExit) as ctx:
                cli_main([
                    "--mode", "local",
                    "--dsh-harness-url", "http://127.0.0.1:3081",
                    "--public-base-url", "https://example.com",
                ])
            self.assertIn("--public-base-url", str(ctx.exception))

            captured = {}

            def fake_config(app, **kwargs):
                captured.update(kwargs)
                return object()

            with (
                patch("uvicorn.Config", side_effect=fake_config),
                patch("uvicorn.Server") as server_cls,
            ):
                server_cls.return_value.run.return_value = None
                rc = cli_main(["--mode", "local", "--dsh-harness-url", "http://127.0.0.1:3081"])
            self.assertEqual(rc, 0)
            self.assertEqual(captured["port"], 18766)
            self.assertEqual(captured["host"], "127.0.0.1")


if __name__ == "__main__":
    unittest.main()
