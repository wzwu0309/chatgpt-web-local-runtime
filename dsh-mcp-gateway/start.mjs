#!/usr/bin/env node
// Boot the ChatGPT -> DSH bridge stack (macOS / Linux / Windows):
//
//   node start.mjs           public OAuth mode (default):
//                            DSH host :3081 -> quick tunnel -> Worker -> OAuth gateway :8766
//   node start.mjs --local   local static-Bearer mode (for MCPHub / local MCP clients):
//                            DSH host :3081 -> static-Bearer gateway :18766 (no tunnel/OAuth)
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const isWin = process.platform === 'win32'
const GW_HOME = path.dirname(fileURLToPath(import.meta.url))
process.chdir(GW_HOME)

function fail(msg) {
  console.error(msg)
  process.exit(1)
}

// --- CLI args -----------------------------------------------------------------
let MODE = 'public'
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--local') {
    MODE = 'local'
  } else if (a === '--mode') {
    const val = argv[++i] ?? fail('missing value for --mode (expected public|local)')
    if (val === 'local') MODE = 'local'
    else if (val === 'public' || val === 'oauth') MODE = 'public'
    else fail(`unknown --mode value: ${val} (expected public|local)`)
  } else if (a.startsWith('--mode=')) {
    const val = a.slice('--mode='.length)
    if (val === 'local') MODE = 'local'
    else if (val === 'public' || val === 'oauth') MODE = 'public'
    else fail(`unknown --mode value: ${val} (expected public|local)`)
  } else if (a === '-h' || a === '--help') {
    console.log('usage: node start.mjs [--local | --mode public|local]')
    process.exit(0)
  } else {
    console.error(`unknown arg: ${a}`)
    process.exit(2)
  }
}

// --- env.conf (KEY=VALUE lines, # comments) -----------------------------------
// Parsed into a local map instead of mutating process.env — auth secrets must
// never leak into unrelated child process environments.
const conf = {}
const confPath = path.join(GW_HOME, 'env.conf')
if (fs.existsSync(confPath)) {
  for (const rawLine of fs.readFileSync(confPath, 'utf8').split('\n')) {
    const m = rawLine.replace(/\r$/, '').match(/^\s*([^#\s][^=]*)=(.*)$/)
    if (!m) continue
    let v = m[2].trim()
    if (v.length >= 2 &&
        ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"')))) {
      v = v.slice(1, -1)
    }
    conf[m[1].trim()] = v
  }
}
const cfg = (key, fallback = '') => conf[key] || process.env[key] || fallback

function ensureLocalServiceToken() {
  const existing = cfg('DSH_MCP_SERVICE_TOKEN')
  if (existing && !existing.includes('<') && !existing.includes('>')) return existing
  const token = crypto.randomBytes(32).toString('hex')
  if (fs.existsSync(confPath)) {
    const raw = fs.readFileSync(confPath, 'utf8')
    let next
    if (/^DSH_MCP_SERVICE_TOKEN=/m.test(raw)) {
      next = raw.replace(/^DSH_MCP_SERVICE_TOKEN=.*/m, `DSH_MCP_SERVICE_TOKEN=${token}`)
    } else {
      const sep = raw.length && !raw.endsWith('\n') ? '\n' : ''
      next = `${raw}${sep}\n# Auto-generated static Bearer token for --local mode\nDSH_MCP_SERVICE_TOKEN=${token}\n`
    }
    const tmp = `${confPath}.tmp.${process.pid}`
    fs.writeFileSync(tmp, next, { mode: 0o600 })
    fs.renameSync(tmp, confPath)
    if (!isWin) fs.chmodSync(confPath, 0o600)
    console.log('env.conf: generated DSH_MCP_SERVICE_TOKEN')
  }
  conf.DSH_MCP_SERVICE_TOKEN = token
  return token
}

const DSH_HOME_DIR = cfg('DSH_HOME_DIR', path.join(GW_HOME, 'home'))
const DSH_HOST_PORT = cfg('DSH_HOST_PORT', '3081')
const GATEWAY_PORT = cfg('GATEWAY_PORT', '8766')
const LOCAL_GATEWAY_PORT = cfg('LOCAL_GATEWAY_PORT', '18766')
const WORKSPACE_ALLOWED_ROOT = cfg('WORKSPACE_ALLOWED_ROOT', path.join(os.homedir(), 'data', 'workspace'))
const CLOUDFLARED = cfg('CLOUDFLARED', path.join(GW_HOME, 'bin', isWin ? 'cloudflared.exe' : 'cloudflared'))
const DSH_BIN = path.join(GW_HOME, 'deploy', 'dsh-runtime', 'node_modules', '.bin', isWin ? 'dsh.cmd' : 'dsh')
const GATEWAY_BIN = path.join(GW_HOME, '.venv', isWin ? 'Scripts' : 'bin', isWin ? 'dsh-mcp-gateway.exe' : 'dsh-mcp-gateway')
const STATE_DIR = path.join(GW_HOME, 'state')
const LOG_DIR = isWin ? os.tmpdir() : '/tmp'
const PROXY = cfg('PROXY')
const WORKER_PUBLIC_URL = cfg('WORKER_PUBLIC_URL')
const ADMIN_SECRET = cfg('ADMIN_SECRET')
const curlBin = isWin ? 'curl.exe' : 'curl'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// cordis `name:` fields must be literal paths — substitute <DSH_GW_HOME>.
const PATCH_YML = path.join(GW_HOME, 'deploy', 'dsh', 'chatgpt-bridge.resolved.cordis.yml')
fs.writeFileSync(PATCH_YML,
  fs.readFileSync(path.join(GW_HOME, 'deploy', 'dsh', 'chatgpt-bridge.cordis.yml'), 'utf8')
    .replace(/<DSH_GW_HOME>/g, GW_HOME.replace(/\\/g, '/')))

// --- shared preflight ---------------------------------------------------------
if (!fs.existsSync(WORKSPACE_ALLOWED_ROOT) || !fs.statSync(WORKSPACE_ALLOWED_ROOT).isDirectory()) {
  fail(`WORKSPACE_ALLOWED_ROOT '${WORKSPACE_ALLOWED_ROOT}' does not exist.\nCreate it or set WORKSPACE_ALLOWED_ROOT in env.conf.`)
}
const WORKSPACE = cfg('WORKSPACE', path.join(WORKSPACE_ALLOWED_ROOT, 'default'))
if (fs.existsSync(WORKSPACE) && !fs.statSync(WORKSPACE).isDirectory()) {
  fail(`WORKSPACE '${WORKSPACE}' exists but is not a directory.\nRemove it or set WORKSPACE in env.conf to another path.`)
}
try {
  fs.mkdirSync(WORKSPACE, { recursive: true })
} catch {
  fail(`WORKSPACE '${WORKSPACE}' could not be created.\nCheck permissions or set WORKSPACE in env.conf.`)
}
{
  const r = spawnSync(process.execPath,
    [path.join(GW_HOME, 'deploy', 'dsh', 'validate-additional-roots.cjs')],
    { env: { ...process.env, DSH_SANDBOX_ADDITIONAL_WRITABLE_ROOTS: cfg('DSH_SANDBOX_ADDITIONAL_WRITABLE_ROOTS') }, stdio: 'inherit' })
  if (r.status !== 0) fail('Fix DSH_SANDBOX_ADDITIONAL_WRITABLE_ROOTS in env.conf.')
}

let PIN = ''
let SERVICE_TOKEN = ''
if (MODE === 'local') {
  SERVICE_TOKEN = ensureLocalServiceToken()
  if (SERVICE_TOKEN.length < 16) {
    fail('DSH_MCP_SERVICE_TOKEN must be at least 16 characters')
  }
} else {
  PIN = cfg('DSH_MCP_GATEWAY_ADMIN_PIN')
  if (!PIN) fail('env.conf must set DSH_MCP_GATEWAY_ADMIN_PIN')
  if (/[/\\]/.test(CLOUDFLARED)
      ? !fs.existsSync(CLOUDFLARED)
      : spawnSync(CLOUDFLARED, ['--version'], { stdio: 'ignore' }).error) {
    fail(`cloudflared not found at '${CLOUDFLARED}' — put the binary there or set CLOUDFLARED in env.conf.`)
  }
}

// --- cross-platform process helpers -------------------------------------------
// Daemons spawn detached with their own log file (stdout+stderr together on
// every OS), then unref so this script never waits on them.
function spawnDetached(bin, args, { cwd, env, logFile, cmdWrapOnWin = false }) {
  fs.writeFileSync(logFile, '')
  const fd = fs.openSync(logFile, 'a')
  // .cmd shims need cmd.exe on Windows; wrapping keeps spawn's arg quoting
  // intact (shell:true would break paths with spaces and hits DEP0190).
  const [spawnBin, spawnArgs] = isWin && cmdWrapOnWin
    ? ['cmd.exe', ['/d', '/c', bin, ...args]]
    : [bin, args]
  const child = spawn(spawnBin, spawnArgs, {
    cwd, env,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', fd, fd],
  })
  child.unref()
  fs.closeSync(fd)
}

function stopByPattern(regexStr) {
  if (isWin) {
    spawnSync('powershell', ['-NoProfile', '-Command',
      'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match $env:TARGET_PATTERN } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }'],
      { env: { ...process.env, TARGET_PATTERN: regexStr }, stdio: 'ignore' })
  } else {
    spawnSync('pkill', ['-f', regexStr], { stdio: 'ignore' })
  }
}

function isRunningByPattern(regexStr) {
  if (isWin) {
    const r = spawnSync('powershell', ['-NoProfile', '-Command',
      'if (Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match $env:TARGET_PATTERN }) { exit 0 } else { exit 1 }'],
      { env: { ...process.env, TARGET_PATTERN: regexStr }, stdio: 'ignore' })
    return r.status === 0
  }
  return spawnSync('pgrep', ['-f', regexStr], { stdio: 'ignore' }).status === 0
}

async function probeUrl(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2000) })
    return r.ok
  } catch {
    return false
  }
}

function curlOk(args) {
  return spawnSync(curlBin, args, { stdio: ['ignore', 'ignore', 'inherit'] }).status === 0
}

// --- clean child envs ---------------------------------------------------------
// baseEnv strips all auth secrets so the DSH host never sees ADMIN_SECRET,
// the OAuth PIN, or the local static-Bearer service token.
const baseEnv = { ...process.env }
delete baseEnv.ADMIN_SECRET
delete baseEnv.DSH_MCP_GATEWAY_ADMIN_PIN
delete baseEnv.DSH_MCP_SERVICE_TOKEN

// Windows env keeps the original key casing (usually `Path`) — reuse it so
// the child env doesn't end up with duplicate Path + PATH entries.
const pathKey = Object.keys(baseEnv).find((k) => k.toLowerCase() === 'path') || 'PATH'
const dshEnv = {
  ...baseEnv,
  DSH_HOME: DSH_HOME_DIR,
  DSH_TELEMETRY_DISABLED: '1',
  DSH_MCP_PUBLIC_BASE_URL: WORKER_PUBLIC_URL || 'https://placeholder.invalid',
  DSH_SUBAGENT_DEVIN: cfg('DSH_SUBAGENT_DEVIN'),
  WORKSPACE_ALLOWED_ROOT,
  DSH_SANDBOX_ADDITIONAL_WRITABLE_ROOTS: cfg('DSH_SANDBOX_ADDITIONAL_WRITABLE_ROOTS'),
  [pathKey]: path.dirname(DSH_BIN) + path.delimiter + (baseEnv[pathKey] ?? ''),
}
const permissionMode = cfg('DSH_PERMISSION_MODE')
if (permissionMode) dshEnv.DSH_PERMISSION_MODE = permissionMode

// --- step 1: shared DSH web host ----------------------------------------------
const totalSteps = MODE === 'local' ? 2 : 4
console.log(`[1/${totalSteps}] DSH web host :${DSH_HOST_PORT}`)
const bridgeProbe = `http://127.0.0.1:${DSH_HOST_PORT}/api/chatgpt-bridge/revision`
const hostLog = path.join(LOG_DIR, 'dsh-web-host.log')
if (!await probeUrl(bridgeProbe)) {
  spawnDetached(DSH_BIN,
    ['--profile', 'web', '--patch', PATCH_YML, '--host', '127.0.0.1', '--port', String(DSH_HOST_PORT), '--no-open'],
    { cwd: WORKSPACE, env: dshEnv, logFile: hostLog, cmdWrapOnWin: true })
  for (let i = 0; i < 30 && !await probeUrl(bridgeProbe); i++) await sleep(2000)
}
if (await probeUrl(bridgeProbe)) {
  console.log('  ok')
} else {
  fail(`  FAILED — see ${hostLog}`)
}

// --- local mode: static-Bearer MCP listener only ------------------------------
if (MODE === 'local') {
  console.log(`[2/2] local MCP gateway 127.0.0.1:${LOCAL_GATEWAY_PORT} (static Bearer, no OAuth)`)
  const localLog = path.join(LOG_DIR, 'dsh-mcp-gateway-local.launch.log')
  stopByPattern(`dsh-mcp-gateway.*--mode local.*--port ${LOCAL_GATEWAY_PORT}`)
  await sleep(500)
  spawnDetached(GATEWAY_BIN,
    ['--mode', 'local',
     '--dsh-harness-url', `http://127.0.0.1:${DSH_HOST_PORT}`,
     '--bind-host', '127.0.0.1',
     '--port', String(LOCAL_GATEWAY_PORT)],
    { cwd: GW_HOME, env: { ...baseEnv, DSH_MCP_SERVICE_TOKEN: SERVICE_TOKEN }, logFile: localLog })

  const readyProbe = `http://127.0.0.1:${LOCAL_GATEWAY_PORT}/readyz`
  let ready = false
  for (let i = 0; i < 15; i++) {
    await sleep(500)
    if (await probeUrl(readyProbe)) {
      ready = true
      break
    }
  }
  if (!ready) fail(`  FAILED — see ${localLog}`)
  console.log('  ok')

  console.log('')
  console.log(`ChatGPT MCP URL (conversation binding) : http://127.0.0.1:${LOCAL_GATEWAY_PORT}/chatgpt/mcp`)
  console.log(`Generic MCP URL (per-call workspace)   : http://127.0.0.1:${LOCAL_GATEWAY_PORT}/mcp`)
  console.log(`Health / readiness                     : http://127.0.0.1:${LOCAL_GATEWAY_PORT}/healthz | /readyz`)
  console.log('Auth header                            : Authorization: Bearer <DSH_MCP_SERVICE_TOKEN in env.conf>')
  if (!isWin) {
    console.log(`View token                             : grep '^DSH_MCP_SERVICE_TOKEN=' "${confPath}" | cut -d= -f2`)
  }
  process.exit(0)
}

// --- public OAuth mode (default) ----------------------------------------------
console.log(`[2/4] cloudflared quick tunnel -> :${GATEWAY_PORT}`)
const tunnelLog = path.join(LOG_DIR, 'cloudflared.log')
const tunnelPattern = `cloudflared.*--url http://127\\.0\\.0\\.1:${GATEWAY_PORT}`
let TUNNEL_URL = ''
// Quick-tunnel provisioning is rate-limited per egress IP (429 Tunnelstore)
// and cloudflared exits immediately on it — retry with backoff instead of
// failing the whole launch. Each attempt starts clean so strays can't pile up.
for (let attempt = 1; attempt <= 3 && !TUNNEL_URL; attempt++) {
  stopByPattern(tunnelPattern)
  await sleep(1000)
  // http2 (TCP 7844) survives networks that throttle UDP/QUIC.
  spawnDetached(CLOUDFLARED,
    ['tunnel', '--url', `http://127.0.0.1:${GATEWAY_PORT}`, '--protocol', 'http2', '--no-autoupdate'],
    { cwd: GW_HOME, env: baseEnv, logFile: tunnelLog })
  for (let i = 0; i < 30; i++) {
    await sleep(2000)
    // latin1 + NUL strip: a killed writer can leave binary junk mid-append.
    const m = fs.readFileSync(tunnelLog, 'latin1').replace(/\0/g, '')
      .match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)
    if (m) { TUNNEL_URL = m[0]; break }
    // Provisioning failure kills cloudflared — no point waiting out the minute.
    if (!isRunningByPattern(tunnelPattern)) break
  }
  if (!TUNNEL_URL && attempt < 3) {
    console.log(`  provisioning attempt ${attempt} failed (see ${tunnelLog}); retrying in 15s`)
    await sleep(15000)
  }
}
if (!TUNNEL_URL) fail(`  FAILED — see ${tunnelLog}`)
console.log(`  ${TUNNEL_URL}`)
const tunnelHost = TUNNEL_URL.replace(/^https:\/\//, '')

console.log('[3/4] public origin')
// workers.dev may be unreachable direct; env.conf can set PROXY for outbound calls.
const proxyArgs = PROXY ? ['--proxy', PROXY] : []
let PUBLIC_URL
if (WORKER_PUBLIC_URL && ADMIN_SECRET) {
  PUBLIC_URL = WORKER_PUBLIC_URL.replace(/\/+$/, '')
  if (curlOk(['-sf', '--max-time', '15', ...proxyArgs, '-X', 'PUT', `${PUBLIC_URL}/_upstream`,
      '-H', `Authorization: Bearer ${ADMIN_SECRET}`, '-d', TUNNEL_URL])) {
    console.log(`  published to worker facade: ${PUBLIC_URL}`)
  } else {
    fail('  FAILED: worker upstream registration (check WORKER_PUBLIC_URL/PROXY/ADMIN_SECRET)')
  }
} else {
  PUBLIC_URL = TUNNEL_URL
  console.log('  no facade configured — using tunnel URL directly')
}

console.log(`[4/4] gateway :${GATEWAY_PORT} (public=${PUBLIC_URL})`)
const gatewayLog = path.join(LOG_DIR, 'dsh-mcp-gateway.launch.log')
// Match --public-base-url so restarting the public OAuth gateway never kills a
// co-running --mode local listener sharing the same DSH host.
stopByPattern(`dsh-mcp-gateway.*--dsh-harness-url http://127\\.0\\.0\\.1:${DSH_HOST_PORT}.*--public-base-url`)
await sleep(1000)
spawnDetached(GATEWAY_BIN,
  ['--mode', 'oauth',
   '--dsh-harness-url', `http://127.0.0.1:${DSH_HOST_PORT}`,
   '--port', String(GATEWAY_PORT),
   '--public-base-url', PUBLIC_URL,
   '--allowed-host', tunnelHost,
   '--state-dir', STATE_DIR],
  { cwd: GW_HOME, env: { ...baseEnv, DSH_MCP_GATEWAY_ADMIN_PIN: PIN }, logFile: gatewayLog })
// Fresh tunnel edge registration and worker upstream propagation routinely
// outlast a few seconds — poll briefly instead of probing once.
let ready = false
for (let i = 0; i < 8; i++) {
  await sleep(3000)
  if (curlOk(['-sf', '--max-time', '5', ...proxyArgs,
      `${PUBLIC_URL}/.well-known/oauth-authorization-server`])) {
    ready = true
    break
  }
}
if (ready) {
  console.log('  ok')
} else {
  console.log('  warn: public metadata not reachable after ~30s (check PROXY/worker upstream)')
}

console.log('')
console.log(`ChatGPT connector URL : ${PUBLIC_URL}/chatgpt/mcp`)
console.log(`Gemini connector URL  : ${PUBLIC_URL}/gemini/mcp`)
console.log(`Root MCP URL          : ${PUBLIC_URL}/mcp`)
console.log(`Owner PIN             : ${PIN}`)
