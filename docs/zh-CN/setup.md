# 部署指南（macOS / Linux / Windows）

[English](../en/setup.md) | 中文

[architecture.md](architecture.md) 中架构的平台层。安装器与启动器是跨平台的
Node 脚本（`node install.mjs` / `node start.mjs`），三平台命令完全一致；
`node install.mjs` 把 `dsh-mcp-gateway/` 载荷装成部署目录（macOS/Linux 默认
`~/.dsh-mcp-gateway`，Windows 默认 `%USERPROFILE%\.dsh-mcp-gateway`；
`--target DIR` 可改目标；`start.mjs` 自定位）。

## 前置条件

- **Node.js ≥ 24.9** + npm（npm runtime 的下限是 22.15 —— `zlib.zstd`
  要求，DSH 会话持久化要用）
- **Python 3.12**（`venv`、`pip`）用于网关。macOS/Linux 用 `python3.12`；
  Windows 用 `py -3.12`（无 `py` 时回退 `python`）
- **cloudflared**：
  - macOS：`brew install cloudflared`（原生 arm64/x86_64），或从
    [cloudflared releases](https://github.com/cloudflare/cloudflared/releases)
    下载 `cloudflared-darwin-*` 二进制
  - Windows：`winget install --id Cloudflare.cloudflared`，或从 releases
    下载 `cloudflared-windows-amd64.exe`
  - 把二进制放到部署目录 `bin/cloudflared`（Windows 为 `bin\cloudflared.exe`），
    或把 env.conf 的 `CLOUDFLARED` 直接指到安装路径
- **能出网访问 Worker** —— 启动器要 PUT tunnel URL 并做健康检查。如果你的
  网络直连不了 `*.workers.dev`（如中国大陆），跑一个本地 HTTP(S) 代理并在
  env.conf 设 `PROXY=`。
- 可选 Devin：`devin` CLI —— 见 `devin/`

`@deepseek-ai/dsh` 在 npmjs.org 公开 —— 不需要 `.npmrc` 或私有源。

## 安装

```bash
cd <repo>                      # 项目目录

# 1) 安装器 —— 把 dsh-mcp-gateway/ 复制到目标目录、建 venv、装网关
#    (editable;上游 @faf9606 + 本地扩展)和 npm runtime、
#    生成 env.conf（并自动生成 owner PIN）。
#    原生模块: node-pty/koffi 走自带预编译产物 —— 标准架构无需工具链
#    (allowScripts 表必需；Windows 仅在没有匹配 prebuild 时才需要)。
#    任何时候重跑都只刷新代码 —— env.conf、state/、profile 改动、
#    bin/cloudflared 永不被覆盖。
node install.mjs               # -> ~/.dsh-mcp-gateway(--target DIR 可改)

#    runtime 版本固定在 deploy/dsh-runtime/package.json;升级后需重跑
#    golden-path 验证并重新评估 sandbox-policy 配置。

# 2) Worker 门面 —— 在 Cloudflare 控制台部署 worker/_worker.js;
#    分步说明: docs/zh-CN/cloudflare.md
#    (KV 命名空间绑定为 UPSTREAM,密钥 ADMIN_SECRET 为自定义随机口令,
#    与 env.conf 填同一个值)

# 3) 配置 + 启动 —— 之后都在部署目录里操作
cd ~/.dsh-mcp-gateway          # Windows: cd "$env:USERPROFILE\.dsh-mcp-gateway"
$EDITOR env.conf               # 填 WORKER_PUBLIC_URL / ADMIN_SECRET（PIN 已自动生成）;
                               # CLOUDFLARED 指向你的二进制,或放到 bin/ 下
node start.mjs
```

> 注：`$EDITOR` 表示"用你偏好的编辑器打开"——把它替换成 `vim`、`nano`、
> `code`（VS Code）或 `notepad`（Windows）等任意编辑器命令即可。

可选 Devin：部署目录里的 `devin/README.md` —— 把 package 片段合并进
`home/profiles/web/package.json`、追加 patch 行、设 `DSH_SUBAGENT_DEVIN=1`；
若 DSH host 已在运行，请先停止它，再重跑 `node start.mjs`。

把 ChatGPT 开发者模式连接器指向 `$WORKER_PUBLIC_URL/chatgpt/mcp`，用 owner PIN
完成 OAuth。Gemini 可使用 `$WORKER_PUBLIC_URL/gemini/mcp` 或标准通用入口
`$WORKER_PUBLIC_URL/mcp`。

## `node start.mjs` 启动的服务与端口

每次运行依次拉起以下三部分（幂等，可安全重跑）：

| 组件 | 监听 | 说明 |
|---|---|---|
| DSH web host | `127.0.0.1:3081` | DSH Harness 运行时（工具、沙箱、会话、技能）。先探测 `GET /api/chatgpt-bridge/revision`，健康则**复用不重启**；端口可用 env.conf 的 `DSH_HOST_PORT` 改 |
| cloudflared quick tunnel | 无本地监听（纯出站连接） | 把 `*.trycloudflare.com` 公网地址转发到本机网关端口；每次启动轮换新地址，另有 3 次退避重试应对出口限流 |
| dsh-mcp-gateway | `127.0.0.1:8766` | Python MCP/OAuth 适配层，对外暴露 `/chatgpt/mcp`、`/gemini/mcp`、`/mcp`；端口可用 `GATEWAY_PORT` 改。隧道建立后按新主机名带 `--allowed-host` 重启 |

随后启动器把新 tunnel 地址 `PUT /_upstream` 注册到 Cloudflare Worker（需
env.conf 配好 `WORKER_PUBLIC_URL` + `ADMIN_SECRET`），客户端始终访问固定的
Worker 公网 origin；未配置 Worker 时公网入口退回为 tunnel 地址本身。

日志（macOS/Linux 在 `/tmp/`，Windows 在 `%TEMP%`）：
`cloudflared.log`、`dsh-mcp-gateway.launch.log` —— 启动级，每次启动截断；
`dsh-web-host.log` 只在启动 host 时截断（复用 host 时持续追加，stdout/stderr
合并）。`/tmp/dsh-mcp-gateway.log` 是执行日志（access+调用标记），进程内
单文件 8 MiB 截头限界。健康检查：`GET /api/chatgpt-bridge/revision`。

## 启动与运维

- `node start.mjs` 幂等：每次运行只做端口级进程匹配（POSIX 用 `pkill/pgrep -f`，
  Windows 用 `Win32_Process` CommandLine）替换指向本部署端口的旧 tunnel 与旧
  网关，不影响其他进程；复用活着的 host。
- 如果网络封了 `*.workers.dev`，在 env.conf 设 `PROXY=` —— 启动器自己的
  外发 curl（发布 upstream、健康检查）会走它。外部 MCP 客户端从互联网直连
  Worker，不受影响。
- `env.conf` 由 `start.mjs` 按 KEY=VALUE 解析、不会整体 export 给子进程
  —— DSH host 需要的值必须在启动行显式转发（这就是 `start.mjs` 往 host
  env 里注入 `DSH_SUBAGENT_DEVIN` 的原因）。`ADMIN_SECRET` 只被启动器自身的
  Worker 注册调用使用，绝不进入任何子进程环境。
- cordis patch 的 `name:` 必须是字面量 —— 模板用 `<DSH_GW_HOME>` 占位符，
  `start.mjs` 启动前替换生成 `deploy/dsh/chatgpt-bridge.resolved.cordis.yml`
  （正斜杠在所有平台的 Node 里都有效）。

## 平台差异说明

| | macOS / Linux | Windows |
|---|---|---|
| Shell 工具 | `bash` —— `dsh-bash-sandbox` + seatbelt，完整约束；`shell_session`（持久 bash PTY）可用 | `pwsh` —— `standard` preset 在 win32 自动挂 `tool-pwsh`；契约与 bash 同形（`command` + `description`） |
| 沙箱 | seatbelt，强制 | `windows-acl`，经工作区 SID 的 ACL ACE 做写授权，约束强度较低 —— `workspace-write` 在 Windows 上当尽力而为看 |
| `shell_session` / `remote_machine` / `remote_exec` | 可用 | 留在 `allowExtraTools` 但投影为空（provider 在 win32 禁用）—— 无害；shell 需求由 `pwsh` 覆盖 |
| 关键二进制 | `node_modules/.bin/dsh`、`.venv/bin/dsh-mcp-gateway`、`bin/cloudflared` | `node_modules/.bin/dsh.cmd`、`.venv\Scripts\dsh-mcp-gateway.exe`、`bin\cloudflared.exe` |
| 工作区根默认值 | `~/data/workspace`（启动/回落根 `…/default`） | `%USERPROFILE%\data\workspace`（启动/回落根 `…\default`） |

两侧的工作区根都由 bridge 经 `os.homedir()` 解析。可选 Devin：`devin/` +
`DSH_SUBAGENT_DEVIN=1`；`devinPath` 写绝对路径（如 `~/.local/bin/devin`），
不依赖 PATH。
