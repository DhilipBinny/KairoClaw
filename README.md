<p align="center">
  <img src="assets/logo.png" alt="KairoClaw" width="500" />
</p>

<h3 align="center">Your AI, your rules.</h3>

<p align="center">
A self-hosted, multi-user AI operations platform.<br/>
One agent. Every channel. Full control.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="License" />
  <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen" alt="Node" />
  <img src="https://img.shields.io/badge/docker-ready-2496ED?logo=docker&logoColor=white" alt="Docker" />
  <img src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/PostgreSQL-supported-336791?logo=postgresql&logoColor=white" alt="PostgreSQL" />
</p>

<p align="center">
  <a href="https://www.kairoclaw.com">Website</a> &nbsp;&middot;&nbsp;
  <a href="#why-kairoclaw">Why</a> &nbsp;&middot;&nbsp;
  <a href="#get-started">Get Started</a> &nbsp;&middot;&nbsp;
  <a href="#features">Features</a> &nbsp;&middot;&nbsp;
  <a href="#multi-user">Multi-User</a> &nbsp;&middot;&nbsp;
  <a href="#tools--plugins">Tools</a> &nbsp;&middot;&nbsp;
  <a href="#security">Security</a> &nbsp;&middot;&nbsp;
  <a href="#docs">Docs</a>
</p>

---

<p align="center">
  <img src="assets/screenshots/admin-dashboard.png" alt="Admin Dashboard" width="800" />
</p>

<details>
<summary>More screenshots</summary>

| | |
|---|---|
| <img src="assets/screenshots/chat.png" alt="Chat" width="400" /> | <img src="assets/screenshots/providers.png" alt="Providers" width="400" /> |
| <img src="assets/screenshots/users.png" alt="Users" width="400" /> | <img src="assets/screenshots/sessions.png" alt="Sessions" width="400" /> |
| <img src="assets/screenshots/channels.png" alt="Channels" width="400" /> | <img src="assets/screenshots/settings.png" alt="Settings" width="400" /> |
| <img src="assets/screenshots/cron.png" alt="Cron Jobs" width="400" /> | <img src="assets/screenshots/usage.png" alt="Usage" width="400" /> |

</details>

---

## Why KairoClaw

Most AI tools lock you into one chat window, one provider, one user. KairoClaw is different:

- **One conversation across every channel** — start on Telegram, continue on WhatsApp, finish on the web. Same memory, same context.
- **Your team, your rules** — add users with role-based permissions. Each person gets isolated memory and workspace.
- **Any provider, automatic failover** — Anthropic, OpenAI, Ollama. If one goes down, the next picks up. No code changes.
- **Self-hosted** — your data stays on your infrastructure. No third-party cloud dependency.

---

## Get Started

### Docker (recommended)

```bash
git clone https://github.com/DhilipBinny/KairoClaw.git
cd KairoClaw
docker compose up -d
```

Open **http://localhost:18181/setup** and enter the one-time setup token printed in the server output (`docker logs kairo`, under "FIRST RUN"). The setup page creates your admin account and a permanent API key for you to save; the token works once and expires after 15 minutes (restart the server for a new one). Container and service logs keep that console line, so restrict who can read them until setup is done. Then start chatting.

Setup only runs over HTTPS or on `localhost`, because the setup token and your new admin key would otherwise cross the network unencrypted. To set up a remote server without HTTPS yet, tunnel to it and use the localhost address:

```bash
ssh -L 18181:localhost:18181 your-server
# then open http://localhost:18181/setup on your own machine
```

Works with **Anthropic** (Claude), **OpenAI** (GPT-4o), or **Ollama** (local models).

> **Upgrading an existing install?** Nothing changes: your admin key keeps working. `AGW_ADMIN_KEY` / `AGW_ADMIN_KEY_FILE` is now deprecated. After confirming you can sign in with your key, save it somewhere safe and remove the variable or its mounted secret; rotate the key from **Admin → Users** if you like. Keep `AGW_MASTER_KEY` — it has a separate purpose.

### Bare Metal

```bash
git clone https://github.com/DhilipBinny/KairoClaw.git
cd KairoClaw
./scripts/setup-local.sh
```

Creates a `kairo` CLI with `start`, `stop`, `restart`, `logs`, `build`, `dev`, `status`, `run` commands. Requires Node.js 22+.

---

## Features

| Feature | What it does |
|---------|-------------|
| **Multi-Channel** | Telegram, WhatsApp, Web Chat — unified conversation across all channels |
| **Multi-Provider** | Anthropic (Claude), OpenAI (GPT-4o), Ollama, NVIDIA, Azure, Together, vLLM — auto-failover chain |
| **Multi-User** | Admin, Power User, User roles — per-user workspace, memory, permissions |
| **Smart Memory** | Auto-extracted user profile + session context. Cross-channel, per-user isolated |
| **Model Router** | Auto-selects fast/balanced/powerful model per message complexity. Save costs on simple messages |
| **Smart Compaction** | Two-stage context management — session notes as free compaction summary, eliminates redundant LLM calls |
| **Sandbox Execution** | Docker-based isolated code execution — Node.js, Python, git pre-installed. Per-session persistent containers with network tiers and workspace isolation |
| **Agentic Tool Suite** | Shell exec, file ops, web search/fetch, email, cron, sub-agents, PDF reader, browse |
| **Plugin System** | MCP servers, CLI wrappers, HTTP APIs, OpenAPI auto-discovery — extend without code |
| **Cron Scheduling** | Cron, interval, one-shot tasks with multi-channel delivery |
| **Admin Dashboard** | Providers, models, users, channels, sessions, cron, plugins, MCP, logs, usage, settings — full operational control |
| **Encrypted Secrets** | AES-256-GCM envelope encryption for all API keys and tokens |
| **Database** | SQLite (default) or PostgreSQL — auto-migration between them |
| **System Alerting** | Channel health, provider errors, cron failures — alerts via Telegram, WebSocket, webhook |
| **Automated Backups** | Daily SQLite/PostgreSQL backups with 7-day retention |
| **Thinking Blocks** | Persist and restore Claude's reasoning across session reloads |
| **Model Indicator** | See which model responded per message — configurable per channel and role |

---

## Multi-User

Add your team, family, or clients. Each person gets isolated memory, files, and tool access.

| Role | Access |
|------|--------|
| **Admin** | Full dashboard, all tools unrestricted, manage users |
| **Power User** | All tools — sandbox exec, file writes, cron with scoped access |
| **User** | Safe tools + sandbox — code runs in isolated Docker containers. No host exec |

**One person, all channels** — link Telegram + WhatsApp to the same user. One memory, one scope.

**Onboarding** — someone messages your bot? One click: create account, link channel, approve.

---

## Tools & Plugins

**Built-in tool suite** — file read/write/edit, shell exec, sandbox exec, web search/fetch, email, messaging, cron, memory search, sub-agents, PDF reader, image inspection, browsing.

**Tool permissions** per role from Settings:

| Level | Effect |
|---|---|
| Allow | Available to all users |
| Power User only | Admin + Power User flag required |
| Confirm first | Agent asks before executing |
| Deny | Hidden from agent, blocked at execution |

**Extend with plugins** — no code required:

| Type | What it does | Example |
|------|-------------|---------|
| **MCP** | Model Context Protocol servers | GitHub, Slack, Postgres |
| **CLI** | Wraps any binary with safety controls | `gh`, `docker`, `kubectl`, `jq` |
| **HTTP** | Wraps any REST API with typed params | Currency API, image generation |
| **OpenAPI** | Auto-discovers tools from spec | Self-hosted GPU services |

---

## Security

| Layer | What it does |
|---|---|
| **Encryption at rest** | AES-256-GCM envelope encryption for all API keys and secrets |
| **Scope isolation** | File tools, exec, and memory enforce per-user boundaries |
| **Tool RBAC** | DB-driven, admin-configurable, double-enforced (prompt + execution) |
| **Sandbox Execution** | Docker containers with CapDrop ALL, non-root, PID/memory limits. Users get sandbox only, admin gets host exec |
| **Output redaction** | Span-based engine with 22 secret patterns, priority-based overlap resolution |
| **HMAC API keys** | Keyed hashing for stored API keys (not plain SHA-256) |
| **Signed media URLs** | HMAC-SHA256 time-limited per-file media access |
| **Audit trail** | Tamper-evident hash chain on all tool calls and admin actions |

---

## Admin Dashboard

Full admin dashboard + user portal.

| Admin | User Portal (`/my/`) |
|---|---|
| Dashboard, Personas, Providers, Models | Dashboard |
| Channels, Users, Scoped Channels, WhatsApp | My Sessions |
| MCP Servers, Plugins, Extension | My Usage |
| Cron Jobs, Sessions, Tasks, Progress | My Cron Jobs |
| Logs, Usage, Database, Settings | |

---

## Architecture

```
User → Telegram / WhatsApp / WebChat / API
         │
    Agent Queue (per-session)
         │
    Agent Loop (ReAct: LLM → tools → LLM → ...)
         │
    ┌────┴────┐
    ▼         ▼
 Providers   Tools (built-in + MCP/CLI/HTTP plugins)
    │         │
 Anthropic   File ops, exec, sandbox, web, email,
 OpenAI      memory, cron, sub-agents, browse...
 Ollama
```

**18 packages** · `@agw/types` → `@agw/core` → `@agw/ui` · TypeScript strict · SQLite or PostgreSQL · 900+ tests

---

## Docs

| Document | Description |
|---|---|
| [Multi-User Guide](docs/MULTI-USER.md) | Roles, onboarding, tool permissions, user workspace |
| [Architecture](docs/MULTI-USER-ARCHITECTURE.md) | Scope isolation, permission pipeline, design decisions |
| [Channels](docs/CHANNELS.md) | Telegram, WhatsApp, Web Chat — setup, features, constraints |
| [Database](docs/DATABASE.md) | SQLite vs PostgreSQL, migration, Docker Compose |
| [Memory](docs/MEMORY.md) | Auto-memory system, per-user scoping, consolidation |
| [Sandbox](docs/SANDBOX.md) | Docker sandbox setup, configuration, security, troubleshooting |
| [Product Features](docs/PRODUCT_FEATURES.md) | Complete feature inventory with metrics |

---

<p align="center">
  <strong>MIT License</strong><br/>
  Built with TypeScript, Fastify, SvelteKit, SQLite, and PostgreSQL.
</p>
