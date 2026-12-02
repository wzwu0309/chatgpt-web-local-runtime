# Deployment guide (macOS / Linux / Windows)

English | [中文](../zh-CN/setup.md)

The platform layer of the architecture in [architecture.md](architecture.md).
The installer and launcher are cross-platform Node scripts
(`node install.mjs` / `node start.mjs`) — the commands are identical on all
three platforms. `node install.mjs` installs the `dsh-mcp-gateway/` payload as
the deployment home (default `~/.dsh-mcp-gateway` on macOS/Linux,
`%USERPROFILE%\.dsh-mcp-gateway` on Windows; override with `--target DIR`;
`start.mjs` self-locates).

## Prerequisites

- **Node.js ≥ 24.9** + npm (the npm runtime floor is 22.15 — the `zlib.zstd`
  requirement, needed for DSH session persistence)
- **Python 3.12** (`venv`, `pip`) for the gateway. macOS/Linux use `python3.12`;
  Windows uses `py -3.12` (falls back to `python` when `py` is absent)
- **cloudflared**:
  - macOS: `brew install cloudflared` (native arm64/x86_64), or download a
    `cloudflared-darwin-*` binary from
    [cloudflared releases](https://github.com/cloudflare/cloudflared/releases)
  - Windows: `winget install --id Cloudflare.cloudflared`, or download
    `cloudflared-windows-amd64.exe` from releases
  - Either drop the binary at `bin/cloudflared` (`bin\cloudflared.exe` on
    Windows) inside the deployment home, or point env.conf's `CLOUDFLARED`
    at the install path
- **Outbound access to the Worker** — the launcher PUTs the tunnel URL and
  runs health checks. If your network cannot reach `*.workers.dev` directly
  (e.g. mainland China), run a local HTTP(S) proxy and set `PROXY=` in
  env.conf.
- Optional Devin: the `devin` CLI — see `devin/`

`@deepseek-ai/dsh` is public on npmjs.org — no `.npmrc` or private registry.

## Install

```bash
cd <repo>                      # wherever you keep the project

# 1) installer — copies dsh-mcp-gateway/ to the target, creates the venv,
#    installs the gateway (editable; upstream @faf9606 + local extensions)
#    and the npm runtime, seeds env.conf (with an auto-generated owner PIN).
#    Native modules: node-pty/koffi resolve from shipped prebuilds — no
#    toolchain needed on standard arches (allowScripts table is required;
#    on Windows a toolchain is only needed without a matching prebuild).
#    Re-run any time to refresh code — it never overwrites env.conf,
#    state/, profile edits, or bin/cloudflared.
node install.mjs               # -> ~/.dsh-mcp-gateway   (--target DIR to change)

#    The runtime version is pinned in deploy/dsh-runtime/package.json.
#    After an upgrade, rerun the golden-path checks and review sandbox policy.

# 2) Worker façade — deploy worker/_worker.js in the Cloudflare dashboard;
#    step-by-step: docs/en/cloudflare.md
#    (KV namespace bound as UPSTREAM, secret ADMIN_SECRET = a random
#    passphrase you generate, same value in env.conf)

# 3) config + launch — from now on work inside the deployment home
cd ~/.dsh-mcp-gateway          # Windows: cd "$env:USERPROFILE\.dsh-mcp-gateway"
$EDITOR env.conf               # fill WORKER_PUBLIC_URL and ADMIN_SECRET (PIN is auto-generated);
                               # point CLOUDFLARED at your binary or drop it under bin/
node start.mjs
```

> Note: `$EDITOR` means "open with your preferred editor" — substitute `vim`,
> `nano`, `code` (VS Code), `notepad` (Windows), or any editor command you like.

Optional Devin: `devin/README.md` inside the deployment home — merge the
package snippet into `home/profiles/web/package.json`, append the patch rows,
set `DSH_SUBAGENT_DEVIN=1`, stop any running DSH host, then re-run
`node start.mjs`.

Point the ChatGPT developer-mode connector at `$WORKER_PUBLIC_URL/chatgpt/mcp`
and complete OAuth with the owner PIN. Gemini can use
`$WORKER_PUBLIC_URL/gemini/mcp` or the canonical generic mount,
`$WORKER_PUBLIC_URL/mcp`.

## What `node start.mjs` launches (modes, services & default ports)

The launcher supports two modes (both idempotent and safe to re-run, sharing
one DSH web host):

- **`node start.mjs`** (default, standalone public OAuth mode): brings up the
  DSH web host, a cloudflared quick tunnel, and the OAuth gateway, and
  publishes the tunnel URL to the Cloudflare Worker.
- **`node start.mjs --local`** (local static-Bearer mode): brings up only the
  DSH web host and a loopback static-Bearer MCP listener — **no tunnel, no
  Worker registration, no OAuth routes** — for local MCP aggregators such as
  MCPHub. Both modes can run side-by-side without interfering.

| Component | Listens on | Mode | Notes |
|---|---|---|---|
| DSH web host | `127.0.0.1:3081` | Both (shared) | The DSH Harness runtime (tools, sandbox, sessions, skills). Probed first via `GET /api/chatgpt-bridge/revision` — a healthy host is **reused, not restarted**; override the port with `DSH_HOST_PORT` in env.conf |
| cloudflared quick tunnel | no local listener (outbound only) | Public only | Forwards the rotating `*.trycloudflare.com` public address to the local OAuth gateway port; fresh address per run, with 3 backoff retries against egress rate-limiting |
| dsh-mcp-gateway (OAuth) | `127.0.0.1:8766` | Public only | Exposes `/chatgpt/mcp`, `/gemini/mcp`, `/mcp`, and OAuth routes; override with `GATEWAY_PORT` |
| dsh-mcp-gateway (local) | `127.0.0.1:18766` | `--local` only | Static-Bearer (`DSH_MCP_SERVICE_TOKEN`) loopback MCP listener exposing `/chatgpt/mcp`, `/gemini/mcp`, `/mcp`, plus `/healthz` and `/readyz`; override with `LOCAL_GATEWAY_PORT` |

In public mode, the launcher publishes the fresh tunnel address to the
Cloudflare Worker (`PUT /_upstream`, requiring `WORKER_PUBLIC_URL` +
`ADMIN_SECRET` in env.conf), so clients always use the fixed Worker public
origin; without a Worker configuration the public entry falls back to the
tunnel URL itself.

In `--local` mode, no `cloudflared`, Worker config, or owner PIN is required —
if `DSH_MCP_SERVICE_TOKEN` is missing from `env.conf`, it is auto-generated on
first run. When wiring into MCPHub, point the upstream at
`http://127.0.0.1:18766/chatgpt/mcp`, inject
`Authorization: Bearer ${DSH_MCP_SERVICE_TOKEN}`, set
`passthroughHeaders: ["x-openai-session"]`, and enable `preserveToolNames: true`
on the group.

Logs (under `/tmp/` on macOS/Linux, `%TEMP%` on Windows):
`cloudflared.log`, `dsh-mcp-gateway.launch.log`, and
`dsh-mcp-gateway-local.launch.log` — launch-level, truncated on every run;
`dsh-web-host.log` is truncated only when the host is (re)started (it keeps
appending while the host is reused, stdout/stderr merged).
`dsh-mcp-gateway.log` (public mode) and `dsh-mcp-gateway-local.log` (local
mode) are the execution logs (access + call markers), each head-truncated at
8 MiB inside its process. Health check: `GET /api/chatgpt-bridge/revision`.

## Launch & operate

- `node start.mjs` is idempotent: per run it only replaces tunnels and
  gateways matched to this deployment's ports (`pkill/pgrep -f` on POSIX,
  `Win32_Process` CommandLine matching on Windows), leaving other processes
  alone, and reuses a healthy host.
- If the network blocks `*.workers.dev`, set `PROXY=` in env.conf — the
  launcher's own outbound curls (upstream publish, health checks) go through
  it. External MCP clients reach the Worker directly, unaffected.
- `env.conf` is parsed by `start.mjs` as KEY=VALUE lines and is **not**
  wholesale-exported into child processes — values the DSH host needs must be
  forwarded explicitly on the launch line (which is why `start.mjs` injects
  `DSH_SUBAGENT_DEVIN` into the host env). `ADMIN_SECRET` is used only by the
  launcher's own Worker registration call and never enters any child process
  environment.
- cordis patch `name:` fields must be literal paths — the template uses the
  `<DSH_GW_HOME>` placeholder, and `start.mjs` substitutes it before launch,
  generating `deploy/dsh/chatgpt-bridge.resolved.cordis.yml` (forward slashes
  are valid in Node paths on every OS).

## Platform differences

| | macOS / Linux | Windows |
|---|---|---|
| Shell tool | `bash` — `dsh-bash-sandbox` + seatbelt, full enforcement; `shell_session` (persistent bash PTY) available | `pwsh` — the `standard` preset mounts `tool-pwsh` automatically on win32; same contract shape as bash (`command` + `description`) |
| Sandbox | seatbelt, enforced | `windows-acl` — write grants via workspace-SID ACL ACEs, weaker enforcement; treat `workspace-write` on Windows as best-effort |
| `shell_session` / `remote_machine` / `remote_exec` | available | remain in `allowExtraTools` but project nothing on win32 (providers disabled) — harmless; shell needs are covered by `pwsh` |
| Key binaries | `node_modules/.bin/dsh`, `.venv/bin/dsh-mcp-gateway`, `bin/cloudflared` | `node_modules/.bin/dsh.cmd`, `.venv\Scripts\dsh-mcp-gateway.exe`, `bin\cloudflared.exe` |
| Workspace root default | `~/data/workspace` (launch/fallback root `…/default`) | `%USERPROFILE%\data\workspace` (launch/fallback root `…\default`) |

On both sides the workspace root is resolved by the bridge through
`os.homedir()`. Optional Devin: `devin/` + `DSH_SUBAGENT_DEVIN=1`; write
`devinPath` as an absolute path (e.g. `~/.local/bin/devin`) rather than relying
on PATH.
