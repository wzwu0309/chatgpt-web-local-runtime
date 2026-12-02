# Cloudflare setup

English | [中文](../zh-CN/cloudflare.md)

The Worker façade provides a **stable public origin** for remote MCP
connectors while the quick tunnel rotates. One-time setup in the
Cloudflare dashboard; the free tier is more than enough (100k
requests/day, KV included).

```
start.sh ──PUT /_upstream──> Worker (dsh-gw.<you>.workers.dev)
                                 │  stores tunnel URL in KV (UPSTREAM)
                                 ▼
MCP clients ──all other requests──>  proxied verbatim to the current tunnel
```

## Steps

### 1. Create the Worker

**(1) [Cloudflare dashboard](https://dash.cloudflare.com) → Compute → Workers & Pages → Create application →**
![Workers & Pages → Create application](../images/create-worker-1.png)

**(2) Start with Hello World! →**
![Start with Hello World!](../images/create-worker-2.png)

**(3) Worker name `dsh-gw` → Deploy (ignore the hello-world code for now) →**
![Worker name + Deploy](../images/create-worker-3.png)

**(4) Open the worker → Edit code →**
![worker → Edit code](../images/create-worker-4.png)

**(5) Replace the entire contents with `worker/_worker.js` → Deploy**
![Paste _worker.js → Deploy](../images/create-worker-5.png)

### 2. Create the KV namespace

**[Cloudflare dashboard](https://dash.cloudflare.com) → Storage & databases → Workers KV → Create a KV namespace** — name it e.g.
`dsh-gw-upstream`. The namespace name is yours; what matters is the
**binding name** in the next step.
![Storage & databases → Workers KV](../images/create-kv-1.png)
![Create a KV namespace](../images/create-kv-2.png)

### 3. Bind KV to the Worker as `UPSTREAM`

**Back to the worker → Settings → Bindings → Add binding → KV namespace →**
variable name **`UPSTREAM`** (exact — the code reads `env.UPSTREAM`) →
select the `dsh-gw-upstream` you just created → save.
![worker → Settings → Bindings](../images/bind-upstream-1.png)
![Add binding](../images/bind-upstream-2.png)
![KV namespace binding](../images/bind-upstream-3.png)
![Variable name UPSTREAM + select namespace](../images/bind-upstream-4.png)

### 4. Add the `ADMIN_SECRET`

`ADMIN_SECRET` is **not a Cloudflare API token — it is a random passphrase you generate yourself**. Every time `start.sh` / `start.ps1` obtains a new ephemeral tunnel address it calls `PUT /_upstream` with this passphrase to register the address with the Worker, so strangers can't repoint your public entry.

```bash
# macOS / Linux
openssl rand -hex 32

# Windows (PowerShell)
$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); ($b | ForEach-Object { $_.ToString('x2') }) -join ''
```

**Back to the worker → Settings → Variables and Secrets → Add →**
type **Secret** → name **`ADMIN_SECRET`** →

It is the only credential protecting `PUT /_upstream` — the endpoint that
repoints the public URL at a new tunnel. Copy the value somewhere before saving — Cloudflare hides Secret values after saving, and the next step needs exactly the same value in `env.conf` (the installer only auto-generates the owner PIN, not `ADMIN_SECRET`).
![Variables and Secrets → Add](../images/admin-secret-1.png)
![Type Secret + name ADMIN_SECRET](../images/admin-secret-2.png)

### 5. Fill `~/.dsh-mcp-gateway/env.conf` (auto-created by install.sh / install.ps1)

The worker's URL is shown on its overview page
(`https://dsh-gw.<subdomain>.workers.dev`). In env.conf:

```bash
WORKER_PUBLIC_URL=https://dsh-gw.<subdomain>.workers.dev
ADMIN_SECRET=<the same string as the Worker's secret>
```

WORKER_PUBLIC_URL is the red-boxed field below:
![worker overview page workers.dev URL](../images/env-conf-1.png)

This env.conf `ADMIN_SECRET` must be the same value as the Worker's `ADMIN_SECRET` secret.

## Verify

```bash
# KV binding + code wired? (expected: "upstream not registered yet", HTTP 503)
curl -i "$WORKER_PUBLIC_URL/"

# Admin endpoint protected? (expected: "forbidden", HTTP 403)
curl -i -X PUT "$WORKER_PUBLIC_URL/_upstream" \
  -H "Authorization: Bearer wrong" -d "https://x.trycloudflare.com"
```

Then run `start.sh` — its "published to worker facade" line means the PUT
succeeded. Final check (full chain Worker → tunnel → gateway):

```bash
curl "$WORKER_PUBLIC_URL/.well-known/oauth-authorization-server"   # OAuth JSON
curl "$WORKER_PUBLIC_URL/.well-known/oauth-protected-resource/chatgpt/mcp"
# The resource field should equal "$WORKER_PUBLIC_URL/chatgpt/mcp".
```

## Troubleshooting

| Symptom | Cause |
|---|---|
| `KV binding UPSTREAM is not configured` (500) | binding missing or misnamed — must be exactly `UPSTREAM` |
| `upstream not registered yet` (503) after `start.sh` | the `/_upstream` PUT failed — check `ADMIN_SECRET` and `PROXY` in env.conf |
| `forbidden` (403) on PUT | secret mismatch between Worker and env.conf |
| Worker URL unreachable from your machine | network blocks `*.workers.dev` — set `PROXY=` for the launcher (external clients are unaffected) |

## Security notes

- TLS terminates at Cloudflare, so the Worker can read requests and
  responses. All MCP mounts still require OAuth Bearer tokens;
  tunnel-URL leakage alone grants nothing.
- `ADMIN_SECRET` only guards `PUT /_upstream`; every other path is proxied
  verbatim. A leaked secret lets an attacker repoint your façade at *their*
  upstream — rotate it if that ever happens (update both the Worker secret
  and `env.conf`).
- KV stores exactly one value: the current tunnel origin. No credentials,
  no traffic data.
