#!/usr/bin/env node
// Install (or refresh) the chatgpt-web-local-runtime deployment home.
//
//   node install.mjs [--target DIR]     default: ~/.dsh-mcp-gateway
//
// Copies dsh-mcp-gateway/ to the target, then performs the standard install:
// Python venv + editable gateway, npm DSH runtime, env.conf seed.
//
// Idempotent — re-running refreshes code only. It never overwrites:
//   env.conf, state/, home/profiles/web/* (your profile edits),
//   bin/cloudflared, .venv, node_modules, *.resolved.cordis.yml.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const isWin = process.platform === 'win32'
const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dsh-mcp-gateway')

const CODE_DIRS = [
  'src', 'deploy', 'worker', 'devin',
  'dsh-bridge-plugin', 'dsh-remote-worker-plugin',
  'dsh-shell-session-plugin', 'dsh-task-state-plugin',
]
const TOP_FILES = [
  'pyproject.toml', 'LICENSE', 'README.md', 'env.conf.example',
  'gateway-local-changes.patch', 'start.mjs',
]
const EXCLUDED_DIRS = new Set(['__pycache__', 'node_modules'])

function isExcludedDir(name) {
  return EXCLUDED_DIRS.has(name) || name.endsWith('.egg-info')
}
function isExcludedFile(name) {
  return name.endsWith('.resolved.cordis.yml')
}
function isExcluded(name, isDir) {
  return isDir ? isExcludedDir(name) : isExcludedFile(name)
}

function fail(msg) {
  console.error(msg)
  process.exit(1)
}

function run(bin, args, opts = {}) {
  const r = spawnSync(bin, args, { stdio: 'inherit', ...opts })
  if (r.error) fail(`  FAILED: ${bin}: ${r.error.message}`)
  if (r.status !== 0) fail(`  FAILED: ${bin} ${args.join(' ')} exited ${r.status}`)
}

// Mirror source into target: copy/update every non-excluded entry, then purge
// target entries that no longer exist in source (excluded artifacts survive).
function syncMirrorDir(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true })
  const srcNames = new Set()
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (isExcluded(entry.name, entry.isDirectory())) continue
    srcNames.add(entry.name)
    const s = path.join(srcDir, entry.name)
    const d = path.join(dstDir, entry.name)
    if (entry.isDirectory()) {
      syncMirrorDir(s, d)
    } else if (entry.isSymbolicLink()) {
      fs.rmSync(d, { force: true, recursive: true })
      fs.symlinkSync(fs.readlinkSync(s), d)
    } else {
      fs.copyFileSync(s, d)
      if (!isWin) fs.chmodSync(d, fs.statSync(s).mode & 0o777)
    }
  }
  for (const entry of fs.readdirSync(dstDir, { withFileTypes: true })) {
    if (srcNames.has(entry.name)) continue
    if (isExcluded(entry.name, entry.isDirectory())) continue
    fs.rmSync(path.join(dstDir, entry.name), { force: true, recursive: true })
  }
}

// Seed-only copy: copy files that do not exist in target yet, never clobber.
function syncSeedMissingDir(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true })
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name)
    const d = path.join(dstDir, entry.name)
    if (entry.isDirectory()) {
      syncSeedMissingDir(s, d)
    } else if (!fs.existsSync(d)) {
      fs.copyFileSync(s, d)
    }
  }
}

let target = path.join(os.homedir(), '.dsh-mcp-gateway')
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--target') {
    target = argv[++i] ?? fail(`missing value for --target`)
  } else if (a.startsWith('--target=')) {
    target = a.slice('--target='.length)
  } else if (a === '-h' || a === '--help') {
    console.log('usage: node install.mjs [--target DIR]')
    process.exit(0)
  } else {
    console.error(`unknown arg: ${a}`)
    process.exit(2)
  }
}
fs.mkdirSync(target, { recursive: true })
target = fs.realpathSync(target)

console.log(`[1/4] sync ${SRC} -> ${target}`)
for (const d of CODE_DIRS) syncMirrorDir(path.join(SRC, d), path.join(target, d))
for (const f of TOP_FILES) fs.copyFileSync(path.join(SRC, f), path.join(target, f))
if (!isWin) fs.chmodSync(path.join(target, 'start.mjs'), 0o755)
// Retired launchers: the unified YAML template they reference is purged by
// the mirror sync, so leaving them behind would offer a broken entry point.
for (const legacy of ['start.sh', 'start.ps1']) {
  fs.rmSync(path.join(target, legacy), { force: true })
}
syncSeedMissingDir(path.join(SRC, 'home'), path.join(target, 'home'))
fs.mkdirSync(path.join(target, 'bin'), { recursive: true })
fs.mkdirSync(path.join(target, 'state'), { recursive: true })

console.log('[2/4] Python gateway (.venv + editable install)')
const venvDir = path.join(target, '.venv')
const pipPath = path.join(venvDir, isWin ? 'Scripts' : 'bin', isWin ? 'pip.exe' : 'pip')
if (!fs.existsSync(pipPath)) {
  if (process.env.PYTHON) {
    run(process.env.PYTHON, ['-m', 'venv', venvDir])
  } else if (isWin) {
    const r = spawnSync('py', ['-3.12', '-m', 'venv', venvDir], { stdio: 'inherit' })
    if (r.status !== 0) run('python', ['-m', 'venv', venvDir])
  } else {
    run('python3.12', ['-m', 'venv', venvDir])
  }
}
run(pipPath, ['install', '-q', '-e', '.[server]'], { cwd: target })

console.log('[3/4] DSH runtime (npm)')
const runtimeDir = path.join(target, 'deploy', 'dsh-runtime')
if (isWin) {
  // .cmd shims need cmd.exe; wrapping avoids shell:true arg-quoting bugs.
  run('cmd.exe', ['/d', '/c', 'npm.cmd', 'install', '--no-fund', '--no-audit'], { cwd: runtimeDir })
} else {
  run('npm', ['install', '--no-fund', '--no-audit'], { cwd: runtimeDir })
}

console.log('[4/4] env.conf')
const envConf = path.join(target, 'env.conf')
if (fs.existsSync(envConf)) {
  console.log('  exists — kept')
} else {
  // Both local credentials (owner PIN for public OAuth mode, service token for
  // --local mode) are purely local and safe to auto-generate.
  // ADMIN_SECRET is NOT generated: it is a shared secret configured in the
  // Cloudflare dashboard first, so the local copy must be filled manually.
  const pin = crypto.randomBytes(16).toString('hex')
  const serviceToken = crypto.randomBytes(32).toString('hex')
  const content = fs.readFileSync(path.join(target, 'env.conf.example'), 'utf8')
    .replace(/^DSH_MCP_GATEWAY_ADMIN_PIN=.*/m, `DSH_MCP_GATEWAY_ADMIN_PIN=${pin}`)
    .replace(/^DSH_MCP_SERVICE_TOKEN=.*/m, `DSH_MCP_SERVICE_TOKEN=${serviceToken}`)
  const tmp = `${envConf}.tmp.${process.pid}`
  fs.writeFileSync(tmp, content, { mode: 0o600 })
  fs.renameSync(tmp, envConf)
  if (!isWin) fs.chmodSync(envConf, 0o600)
  console.log('  seeded from env.conf.example — PIN & DSH_MCP_SERVICE_TOKEN auto-generated')
}

console.log(`
Installed to ${target}

Next:
  Public OAuth mode (standalone):
    1. review ${path.join(target, 'env.conf')}            (ADMIN_SECRET, WORKER_PUBLIC_URL, CLOUDFLARED, PROXY? — PIN already generated)
    2. deploy worker/_worker.js on Cloudflare   (KV UPSTREAM + secret ADMIN_SECRET)
    3. put cloudflared at ${path.join(target, 'bin', isWin ? 'cloudflared.exe' : 'cloudflared')}  (or set CLOUDFLARED in env.conf)
    4. node ${path.join(target, 'start.mjs')}

  Local static-Bearer mode (behind MCPHub / local MCP clients, no Cloudflare needed):
    node ${path.join(target, 'start.mjs')} --local
`)
