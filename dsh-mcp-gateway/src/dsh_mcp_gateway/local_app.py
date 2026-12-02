"""Local loopback MCP gateway protected by a static service Bearer token.

Shares the exact same MCP server builder, exposures, and HarnessBridgeClient
as EmbeddedOAuthGateway, but replaces public OAuth + remote-worker endpoints
with a constant-time static Bearer check intended for local aggregators such
as MCPHub.
"""

from __future__ import annotations

import hmac
import json
from collections.abc import Sequence
from contextlib import AsyncExitStack, asynccontextmanager
from typing import Any

from starlette.applications import Starlette
from starlette.routing import Route

from . import build_mcp_server
from .exposure import Exposure
from .gateway_app import RouteCollector, default_exposure_mounts
from .harness_bridge import HarnessBridgeClient

MIN_SERVICE_TOKEN_LEN = 16


def build_loopback_transport_security(extra_hosts: Sequence[str] = ()):
    """DNS-rebinding allowlist restricted to loopback hosts and origins."""
    from mcp.server.transport_security import TransportSecuritySettings

    allowed_hosts = [
        "127.0.0.1:*",
        "localhost:*",
        "[::1]:*",
        *extra_hosts,
    ]
    allowed_origins = [
        "http://127.0.0.1:*",
        "http://localhost:*",
        "http://[::1]:*",
    ]
    return TransportSecuritySettings(
        enable_dns_rebinding_protection=True,
        allowed_hosts=list(dict.fromkeys(allowed_hosts)),
        allowed_origins=list(dict.fromkeys(allowed_origins)),
    )


class StaticBearerAuthASGI:
    """ASGI wrapper requiring an exact `Authorization: Bearer <token>`."""

    def __init__(self, app: Any, bearer_token: str) -> None:
        if not bearer_token or len(bearer_token) < MIN_SERVICE_TOKEN_LEN:
            raise ValueError(f"bearer_token must be at least {MIN_SERVICE_TOKEN_LEN} characters")
        self.app = app
        self._expected = bearer_token.encode("utf-8")

    def _is_authorized(self, scope: dict[str, Any]) -> bool:
        auth_values = [
            value
            for name, value in scope.get("headers", ())
            if name.lower() == b"authorization"
        ]
        if len(auth_values) != 1:
            return False
        try:
            raw = auth_values[0].decode("latin-1").strip()
        except UnicodeDecodeError:
            return False
        scheme, sep, token = raw.partition(" ")
        if not sep or scheme.lower() != "bearer":
            return False
        token = token.strip()
        if not token or any(ch.isspace() for ch in token):
            return False
        return hmac.compare_digest(token.encode("utf-8"), self._expected)

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") == "http" and not self._is_authorized(scope):
            body = json.dumps({"error": "unauthorized"}).encode("utf-8")
            await send(
                {
                    "type": "http.response.start",
                    "status": 401,
                    "headers": [
                        (b"content-type", b"application/json"),
                        (b"content-length", str(len(body)).encode("ascii")),
                        (b"cache-control", b"no-store"),
                        (b"www-authenticate", b"Bearer"),
                    ],
                }
            )
            await send({"type": "http.response.body", "body": body})
            return
        await self.app(scope, receive, send)


class LocalBearerGateway:
    """Static-Bearer ASGI gateway serving path-selected DSH MCP exposures."""

    def __init__(
        self,
        harness_bridge: HarnessBridgeClient,
        service_token: str,
        *,
        mounts: dict[str, Exposure] | None = None,
        project_dsh_tools: bool = False,
    ) -> None:
        if harness_bridge is None:
            raise ValueError("harness_bridge is required")
        if not service_token or len(service_token) < MIN_SERVICE_TOKEN_LEN:
            raise ValueError(f"service_token must be at least {MIN_SERVICE_TOKEN_LEN} characters")
        resolved_mounts = dict(mounts) if mounts is not None else default_exposure_mounts()
        if not resolved_mounts:
            raise ValueError("at least one exposure mount is required")
        for path, exposure in resolved_mounts.items():
            if not path.startswith("/") or len(path) < 2 or path.endswith("/"):
                raise ValueError(f"invalid exposure mount path: {path!r}")
            if not isinstance(exposure, Exposure):
                raise TypeError(f"unsupported exposure implementation at {path!r}")

        self.harness_bridge = harness_bridge
        self.service_token = service_token
        self.mounts = resolved_mounts
        self.project_dsh_tools = project_dsh_tools
        self._routes = RouteCollector()

    def custom_route(self, path: str, *, methods: list[str], name: str | None = None, include_in_schema: bool = True):
        return self._routes.custom_route(path, methods=methods, name=name, include_in_schema=include_in_schema)

    def exposure_health(self) -> dict[str, Any]:
        """Health signals keyed by exposure implementation, collapsing shared instances."""
        health: dict[str, Any] = {}
        for exposure in self.mounts.values():
            exposure_health = exposure.health()
            if not exposure_health:
                continue
            key = exposure.name
            if key not in health:
                health[key] = exposure_health
        return health

    def build_app(
        self,
        *,
        json_response: bool = True,
        transport_security: Any | None = None,
        host: str = "127.0.0.1",
    ) -> Starlette:
        """Build the outer Starlette ASGI app without OAuth or remote-worker routes."""
        effective_security = transport_security or build_loopback_transport_security()
        child_apps: list[Starlette] = []
        routes: list[Route] = []
        for path, exposure in self.mounts.items():
            server = build_mcp_server(
                self.harness_bridge,
                exposure=exposure,
                project_dsh_tools=self.project_dsh_tools,
            )
            child = server.streamable_http_app(
                streamable_http_path=path,
                json_response=json_response,
                transport_security=effective_security,
                host=host,
            )
            child_apps.append(child)
            routes.append(
                Route(
                    path,
                    endpoint=StaticBearerAuthASGI(child, self.service_token),
                )
            )

        routes.extend(self._routes.routes)

        @asynccontextmanager
        async def lifespan(_app: Starlette):
            async with AsyncExitStack() as stack:
                for child in child_apps:
                    await stack.enter_async_context(child.router.lifespan_context(child))
                yield {}

        return Starlette(
            debug=False,
            routes=routes,
            lifespan=lifespan,
        )
