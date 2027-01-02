# KairoClaw — Product Features

> **KairoClaw** — A self-hosted personal AI gateway that connects LLMs to messaging channels, tools, and scheduled tasks. Multi-user, multi-channel, fully self-hosted.
>
> Version: 3.0 | Updated: 2026-06-16 | Audited from source code

---

## At a Glance

| Metric | Value |
|--------|-------|
| API endpoints | 104 REST + 1 WebSocket |
| Built-in tools | 38 (files, exec, sandbox, web, browser, messaging, memory, email, agents, PDF, plugins, grep, glob, todo, sleep, plan mode) |
| Channels | 4 (Telegram, WhatsApp, Web Chat, REST API) |
| LLM providers | 4+ (Anthropic, OpenAI, Ollama, plus any OpenAI-compatible via baseUrl — NVIDIA, Azure, Together, vLLM) |
| Known models | Auto-discovered from providers + unlimited custom |
| Database tables | 18 data + 1 schema_migrations |
| Config options | 30+ across 10 sections |
| Slash commands | 8 (7 unique actions) |
| Log categories | 15 structured categories |
| Monorepo packages | 18 (@agw/* packages) |
| Tests | 900+ (vitest) |
| SQLite migrations | 16 |
| PostgreSQL migrations | 10 |
| Lines of TypeScript | ~51,000 |

---

## Architecture Overview

### High-Level System Architecture

KairoClaw is a single-process Node.js application built as a pnpm monorepo with 18 packages. All packages share the `@agw/*` namespace. The `@agw/types` package is the dependency root (zero deps), and `@agw/core` is the application shell that wires everything together.

**Inbound path:** User → Channel (Telegram/WhatsApp/WebChat/API) → Agent Queue → Agent Loop → LLM Provider → Tool Execution → Response → Channel → User

**Tool execution:** Agent Loop → Tool Platform (permission check) → Tool Implementation (38 built-in + plugins) → Tool Result → back to Agent Loop for next LLM round

**Memory path:** After each conversation turn → Auto-memory extraction (fire-and-forget) → Session notes + User profile → Persisted to file system per-user scope

**Provider failover:** Primary provider fails → classify error → if retriable: backoff + retry (max 3) → if not: walk fallback chain → if all fail: emit alert + return error

### Build & Package Dependency Order

```
Layer 0 (foundation):  types
Layer 1 (utilities):   logger, schemas, security, database, mcp-client
Layer 2 (platform):    tool-platform, tools-common, provider-bridge, sandbox
Layer 3 (intelligence): cron, memory-engine, agent-core, plugins
Layer 4 (application):  core (main server — imports all above)
Layer 5 (presentation): ui (SvelteKit — independent build)
```

Each package owns its own constants, types, and tests. No circular dependencies. Types must build first; all others can build in parallel within their layer.

### Key Design Patterns

- **Adapter pattern:** DatabaseAdapter interface → SQLiteAdapter or PostgresAdapter (same API, different backends)
- **Registry pattern:** ToolRegistry (tool definitions, permissions, execution), ProviderRegistry (LLM providers, failover)
- **Observer/callback pattern:** AlertManager emitters, progress bus, WebSocket broadcast
- **Queue pattern:** AgentQueue serializes requests per session (prevents concurrent agent runs for same user)
- **State machine:** Alert lifecycle (INACTIVE → PENDING → FIRING → RESOLVED) with timer-based transitions

---

## 1. Agent System (ReAct Loop)

The core of KairoClaw — a multi-round agent that calls LLMs, executes tools, and manages context.

### How It Works
1. User sends a message via any channel
2. Agent builds system prompt (persona files + memory + tool definitions)
3. LLM call → if tool calls in response → execute tools → feed results back → repeat
4. Maximum 25 rounds per turn (configurable)
5. Final text response delivered to the user's channel

### Features
- **Streaming**: Token-by-token streaming via WebSocket (text only, not tool calls)
- **Vision**: Detects model capabilities, builds multimodal content with base64 images
- **Smart context compaction**: Two-stage — soft clean at 50% (strips old tool results, no LLM call) + hard compact at 75% (structured LLM summary with Active Tasks / Resolved Topics / Key Facts)
- **Content-aware token estimation**: Code = 3.2 chars/token, text = 3.8 (not fixed 4)
- **Tool output budget**: 10KB per tool, 30KB per round — prevents context overflow
- **LLM metrics**: Every call logged with inputTokens, outputTokens, latencyMs, costUsd, stopReason
- **Auto-memory**: After each real conversation, extracts new facts to layered memory (fire-and-forget, doesn't block response)
- **Output safety**: Redacts 10+ secret patterns (API keys, JWTs, DB URLs, OAuth tokens)
- **Prompt injection detection**: Flags 7 known patterns (not blocking — logs only)

### Slash Commands
| Command | Action |
|---------|--------|
| `/new` / `/reset` | Clear session messages |
| `/status` | Show session stats (turns, tokens, model, compaction) |
| `/compact` | Force context compaction |
| `/model [provider/model \| auto]` | Show or switch this chat's model (`auto` returns it to routing or the primary). A linked account can change its own private chat; in a group only a linked admin can. The Model Choice setting decides which roles may choose at all (default: admins only). An administrator force model overrides every choice |
| `/sessions` | In a private chat with a linked account: list your own recent sessions with channel, last activity and first message (up to 20; admins see everyone's on the Sessions page) |
| `/help` | List commands |
| `/stop` | Stop the reply running in this conversation, on every channel (it does not wait behind the reply) |

### System Prompt
Built from workspace persona files, automatically loaded:
- `IDENTITY.md` — agent name, role
- `SOUL.md` — personality, tone
- `USER.md` — user info, preferences
- `AGENTS.md` — operating rules
- `MEMORY.md` — curated notes
- `memory/PROFILE.md` — long-term memory (auto-generated)
- `memory/sessions/*.md` — recent session notes (last 3 days)

### Limitations
- Token estimation is heuristic (not an actual tokenizer)
- Hard compaction requires an LLM call (can fail, falls back to structured extraction)
- Parallel tool execution for safe tools (sequential for side-effect tools)
- No multi-agent routing
- No structured output / JSON mode enforcement

---

## 2. LLM Providers

### Supported Providers

| Provider | Auth Methods | Models | Unique |
|----------|-------------|--------|--------|
| **Anthropic** | API Key (`sk-ant-*`) OR OAuth Token (`sk-ant-oat-*`) | Claude Opus, Sonnet, Haiku | OAuth lets you use Claude Pro/Max subscription |
| **OpenAI** | API Key | GPT-4o, GPT-4.1, o3-mini | — |
| **Ollama** | None (local) | Any Ollama model | Auto-discovered via `/api/show` |

### Features
- **Automatic failover**: Primary → fallback provider on timeout/429/500/network error
- **Exponential backoff**: Rate limit retry (max 3 attempts, 2^n + jitter)
- **Failover event log**: Last 50 failover events tracked
- **Model capabilities registry**: Context window, vision, tools, cost — per model
- **Ollama auto-discovery**: Context length, vision, tool support detected from running models via API
- **Admin-editable overrides**: Override any model's capabilities from the UI
- **Unknown model enforcement**: Must configure capabilities before activating
- **Credentials from admin UI**: API keys saved to unified SecretsStore, no file editing needed
- **Runtime reinitialization**: Provider registry rebuilds when credentials change

### Model Capabilities (built-in)

| Model | Context | Max Output | Vision | Cost (in/out per 1M) |
|-------|---------|-----------|--------|------|
| claude-opus-4-6 | 200K | 16K | Yes | $15/$75 |
| claude-sonnet-4-6 | 200K | 8K | Yes | $3/$15 |
| claude-haiku-4-5 | 200K | 8K | Yes | $0.8/$4 |
| gpt-4.1 | 1M | 32K | Yes | $2/$8 |
| gpt-4o | 128K | 16K | Yes | $2.5/$10 |
| gpt-4o-mini | 128K | 16K | Yes | $0.15/$0.6 |
| o3-mini | 200K | 100K | No | $1.1/$4.4 |

### Limitations
- Smart model routing: rule-based + optional LLM classifier routes messages to fast/standard/powerful tiers
- Model switching per chat with `/model` or the web chat's model picker; a switch applies from the next message. Admins decide who may switch (nobody, admins only, or admins and users)
- Anthropic/OpenAI model APIs don't expose capabilities — relies on hardcoded + user overrides
- No Google Gemini, Mistral, or other providers yet

---

## 3. Tool System

### Built-in Tools (23)

| Tool | Description | Security |
|------|-------------|----------|
| `read_file` | Read file with offset/limit | Path traversal + symlink protection |
| `write_file` | Create/write files (max 10MB) | Path traversal protection |
| `edit_file` | Find and replace exact text | Path traversal protection |
| `list_directory` | List files with sizes | Workspace-restricted |
| `exec` | Shell commands (max 120s timeout) | Env allowlist (only PATH, HOME, SHELL, etc.) |
| `web_fetch` | Fetch URL content (max 50K chars) | SSRF protection (blocks private IPs) |
| `web_search` | Brave Search API | Requires API key |
| `send_message` | Send to Telegram/WhatsApp/Web | Requires explicit target |
| `send_file` | Send file to channel | Path traversal protection |
| `session_status` | Get current session info | Read-only |
| `manage_cron` | Create/list/update/delete/run cron jobs | Validates delivery targets |
| `memory_search` | Semantic search over memory files | Top-N with relevance scoring |
| `memory_read` | Read specific memory file | Workspace-restricted |
| `inspect_image` | Analyze image via vision model | Path traversal protection |
| `manage_plugins` | List/enable/disable plugins | Admin or elevated only |
| `read_pdf` | Parse and extract PDF content | Path traversal protection |
| `send_email` | Send email via configured SMTP | Requires SMTP config |
| `browse` | Full browser automation (19 actions) | SSRF + ad blocking + per-user isolation |
| `image_generate` | Create or edit images (prompt, reference images, mask) with the provider set as the image model on Providers & Models | Power User only, monthly USD cap, per-user daily limit, scoped input paths, provider errors never surfaced |
| `spawn_agent` | Launch a sub-agent for parallel tasks | Inherits caller permissions |
| `kill_agent` | Terminate a running sub-agent | Must own the agent |
| `sandbox_exec` | Execute commands in Docker container | CapDrop ALL, non-root, PID/memory limits |
| `sandbox_read_file` | Read files from sandbox container | Path validation |
| `sandbox_write_file` | Write files into sandbox container | Base64 encoding, 512KB limit |
| `sandbox_list_files` | List directory in sandbox container | Path validation |

### Sandbox Execution

Docker-based isolated code execution. Regular users run code in sandboxed containers instead of on the host.

- **Persistent per-session containers** — installed packages and files survive across tool calls
- **Pre-installed**: Debian bookworm-slim, Node.js 22, Python 3.12, npm, pnpm, pip, git, curl, jq
- **Network tiers**: Open (unrestricted), Locked (no network) — per role
- **Workspace mounts**: Read-write, Read-only, None — per role
- **Container hardening**: CapDrop ALL, no-new-privileges, non-root (uid 1000), PID/memory limits, OOM score adjustment, ulimits, Init for zombie reaping
- **Idle cleanup**: containers destroyed after 15 minutes of inactivity
- **Per-user limits**: max 5 containers per user, 30 global
- **Admin UI**: Settings page with enable/disable, image, network, workspace, resource limits, active container list
- **File tools**: sandbox_read_file (with offset/limit), sandbox_write_file (base64 safe), sandbox_list_files
- **Permission enforcement**: regular users get sandbox_exec only, exec denied. Admin gets both.

See [docs/CONTAINERS.md](CONTAINERS.md) for setup and configuration.

### MCP (Model Context Protocol)
- Install tool servers from curated catalog or custom config
- Catalog includes: GitHub, Slack, Google Drive, Postgres, MySQL, and more
- Servers stored in config.json, secrets in unified secrets.json
- Auto-reconnect with exponential backoff (max 10 attempts, 60s max delay)
- Tool pinning: detects and warns when a server's tool set changes
- Dynamic tool registration: MCP tools appear alongside built-in tools
- Admin UI: one-click install, env var configuration, enable/disable, reconnect

### Tool Security
- **Exec**: environment allowlist (not denylist) — child processes get only PATH, HOME, SHELL, TERM, LANG, NODE_ENV, TZ
- **Files**: path traversal protection with symlink escape detection — restricted to workspace + /tmp
- **Web**: SSRF protection — blocks localhost, 10.x, 172.16-31.x, 192.168.x, 169.254.x, cloud metadata endpoints
- **Budget**: 10KB per tool result, 30KB total per round — prevents context overflow
- **Permissions**: RBAC per tool — allow, deny, or confirm (requires approval)
- **Audit**: every tool call recorded with name, args, result, status, duration

### Browser Tool (`browse`)

Full headless Chromium browser for the AI agent — enables JavaScript-rendered pages, form filling, login flows, and multi-step web automation.

**Architecture:**
- **Playwright-core** + system Chromium (bundled in Docker image)
- Single tool with flat schema (19 actions) — compatible with all LLM providers
- Per-user isolated `BrowserContext` (cookies, storage, tabs never shared)
- Numbered element refs for unambiguous targeting (no CSS selectors or coordinates)

**Actions (22):**

| Action | Purpose |
|--------|---------|
| `navigate` | Go to URL, return page snapshot with numbered refs |
| `click` | Click element by ref number |
| `type` | Type into input by ref, optional submit |
| `press` | Press keyboard key (Enter, Tab, Escape, etc.) |
| `select` | Select dropdown option by ref |
| `fill` | Batch fill multiple form fields at once |
| `snapshot` | Get current page content with refs |
| `screenshot` | Capture page as JPEG image |
| `wait` | Wait for text, URL, or duration |
| `scroll` | Scroll page up/down |
| `back` | Navigate back in history |
| `tabs` | List open tabs |
| `hover` | Hover element by ref |
| `forms` | Detect all forms — structured field list with refs |
| `saveSession` | Save cookies/login state to named profile |
| `loadSession` | Restore saved session (stay logged in) |
| `listSessions` | List saved session profiles |
| `deleteSession` | Delete a saved profile |
| `close` | End browser session |

**Numbered Refs (key differentiator):**
```
Snapshot returns:
  [ref=1] [input type=text] "Search"
  [ref=2] [button] "Go"
  [ref=3] [link] "Sign In"

Agent calls: click(ref=2) → unambiguous, no text matching
```

**Session Persistence:**
- Save cookies + localStorage after login → reuse across conversations
- Stored per-user in `scopes/{userId}/browser-sessions/{name}.json`
- File permission 0600, path traversal impossible (name sanitized)
- Navigate with `session` param auto-restores saved cookies

**Form Detection:**
- `forms` action returns structured form data:
  ```json
  {
    "name": "Login",
    "fields": [
      {"ref": 3, "type": "email", "label": "Email", "required": true},
      {"ref": 4, "type": "password", "label": "Password", "required": true}
    ],
    "submitButton": {"ref": 5, "text": "Sign In"}
  }
  ```
- Combined with `fill` for one-shot form completion

**Performance:**
- Network resource blocking: ads, trackers, fonts auto-blocked (~2-3x faster page loads)
- `networkidle` wait instead of fixed timeouts
- Auto-retry with fuzzy fallback chain when elements not found
- Max 100 interactive elements per snapshot (prevents token explosion)

**Security:**
- SSRF protection: blocks private IPs, cloud metadata endpoints, DNS rebinding check
- Request interception blocks all sub-resource requests to private networks
- Password values redacted in snapshots and form responses (`[REDACTED]`)
- Dialog auto-dismiss (alert/confirm/prompt) prevents agent getting stuck
- Pre-existing `data-kc-ref` attributes cleared before each snapshot (prevents ref spoofing)
- Session files validated on load (schema checks)
- Per-user browser context — cookies never cross users
- Permission: `power_user` by default (admin + elevated users only)

**Resource Management:**
- Max 5 concurrent browser sessions (oldest evicted)
- Max 5 tabs per context (popups auto-closed beyond limit)
- 5-minute idle timeout, 30-minute absolute timeout
- JS heap limited to 256MB per renderer
- Downloads disabled (prevents disk filling)
- Browser process auto-closed when no sessions active

**vs `web_fetch`:**

| | `web_fetch` | `browse` |
|--|-------------|----------|
| Speed | Fast (~1-2s) | Slower (~5-10s per action) |
| JavaScript | No (static HTML only) | Full rendering |
| Interaction | Read-only | Click, type, fill, navigate |
| Login flows | Not possible | Save/restore sessions |
| Token cost | Low | Higher (snapshot per action) |
| Best for | Static pages, docs, APIs | SPAs, dashboards, forms, authenticated sites |

### Limitations
- No HTTP POST/PUT/PATCH tool (only GET via web_fetch)
- Parallel execution for safe tools, sequential for side-effect tools
- Tool approval workflow UI not built (backend exists)
- No custom tool registration via API (only MCP or built-in)
- Browser sessions not encrypted at rest (file permission 0600 only)
- No iframe or shadow DOM support in snapshots

---

## 4. Channels

### Telegram
- **Type**: Dedicated bot account via @BotFather
- **Messages**: Text, photo (→ vision), document, voice (saved to disk)
- **Groups**: Configurable — enable/disable, require @mention or reply
- **Allow-list**: By user/group ID
- **Hot-reload**: Enable/disable from admin UI without restart
- **AI images**: Agent can send images inline from responses

### WhatsApp
- **Type**: Linked device via QR code (uses your phone number)
- **Messages**: Text, image (→ vision), document, voice, video
- **Groups**: Configurable — enable/disable, require @mention or reply
- **LID resolution**: Handles WhatsApp's Linked Identity system transparently
- **Allow-list**: By phone number
- **Read receipts**: Configurable
- **Auto-reconnect**: Exponential backoff on disconnection
- **Hot-reload**: Enable/disable from admin UI without restart

### Web Chat
- **Type**: Built-in WebSocket (`/ws`)
- **Features**: Real-time streaming, multi-session, tool visualization
- **Auth**: API key authentication

### Limitations
- WhatsApp bot IS your phone number (no separate bot identity)
- WhatsApp uses unofficial Baileys protocol (can break on updates)
- Voice messages transcribed via OpenAI-compatible whisper endpoint (configurable)
- Documents saved but not parsed
- No Slack, Discord, or SMS channels yet

---

## 5. Cron & Scheduled Tasks

### Schedule Types
- `cron`: Standard 5-field expressions (e.g., `0 9 * * *` = daily 9 AM)
- `every`: Interval in milliseconds (minimum 5 seconds)
- `at`: One-shot at a specific ISO timestamp

### Features
- **Timezone support**: IANA timezones (e.g., `Asia/Singapore`)
- **Multi-channel delivery**: Per-target routing — different chat IDs per channel
- **Multi-platform**: Same job delivers to Telegram AND WhatsApp AND Web
- **Announce mode**: Agent generates text, scheduler delivers (no tool interference)
- **Validation**: Cron syntax, interval minimum, date format checked on creation
- **Auto-disable**: Jobs with missing delivery targets disabled with clear error
- **LLM-managed**: Agent can create/update/delete cron jobs via `manage_cron` tool
- **DB-backed**: Cron jobs stored in database with per-user ownership
- **Auto-migration**: Legacy JSON-file cron jobs automatically migrated to DB on startup
- **Admin UI**: Dynamic delivery target editor with per-channel inputs

### Heartbeat Service
- Periodic health check / keep-alive (configurable interval, default 30 min)
- Runs agent with monitoring prompt
- Alerts delivered to configured channel

### Limitations
- No run history (only last result per job)
- No failure alerting
- No model/persona override per job
- Maximum 50 jobs
- Minute-level granularity (not second-level)

---

## 6. Memory System

### Two-Layer Architecture

| Layer | File | Retention | Purpose |
|-------|------|-----------|---------|
| **Profile** | `memory/PROFILE.md` | Permanent | User identity, preferences, key facts |
| **Sessions** | `memory/sessions/YYYY-MM-DD.md` | 7 days | Daily conversation notes |

### Features
- **Smart deduplication**: Reads existing memory before saving — only NEW facts added
- **Skips non-conversations**: Cron and heartbeat sessions ignored
- **Consolidation**: Merges session notes into updated profile (manual or scheduled)
- **Auto-cleanup**: Expired session files deleted (>7 days)
- **System prompt injection**: Profile + last 3 days of sessions loaded at start of every conversation
- **Workspace memory search**: Semantic search over memory files with relevance scoring
- **Chunked indexing**: 400-token chunks with 80-token overlap for search

### Limitations
- No semantic/vector search (keyword-based only)
- No explicit `/remember` or `/forget` commands
- No memory management UI
- Consolidation must be triggered manually (no auto-schedule yet)

---

## 7. Observability

### Logging (Three Destinations)
1. **Terminal**: pino-pretty (colorized, human-readable)
2. **File**: `~/.agw/logs/server-YYYY-MM-DD.log` (daily rotation, 7-day retention)
3. **Ring buffer**: Last 1000 entries for admin UI

### Structured Categories
`llm`, `tool`, `mcp`, `channel.telegram`, `channel.whatsapp`, `channel.web`, `cron`, `memory`, `auth`, `config`, `http`, `system`

### LLM Metrics (per call)
- Model, provider, input/output tokens
- Latency (ms), cost estimate (USD)
- Stop reason (end_turn, tool_use, max_tokens)
- Round number, tool call count

### Admin UI
- **Live tab**: Real-time log view with level + category filters, auto-scroll
- **Search tab**: Full-text search across persisted log files with date range
- **Expandable entries**: Click any log to see full structured JSON
- **Log files list**: Available files with sizes
- **Runtime log level control**: Change verbosity without restart

### Usage Tracking
- Per-LLM-call recording: model, provider, tokens, cost
- Stored in SQLite `usage_records` table
- Cost estimation from model registry pricing

### Limitations
- Usage UI incomplete (data shape mismatch — Beta)
- No dashboard charts or graphs
- No cost budget / alerting
- No metrics export (Prometheus, etc.)

---

## 8. Security

### Authentication & Authorization
- API key authentication (Bearer token)
- Role-based access: **admin**, **user** (+ optional `elevated` toggle per user)
  - admin: full access — all tools, config, user management
  - user: safe tools + sandbox execution (no host exec, cron, write_file — sandbox_exec available)
  - user + elevated: all tools (admin grants per user)
- Session ownership enforcement (non-admins see only their own sessions)
- Deactivated users rejected with 403 on every request
- Login rate limiting with map cap and expiry eviction
- Runtime role validation (invalid DB roles rejected)

### Secrets Management
- **Unified SecretsStore** (`secrets.enc`) — **encrypted at rest** with AES-256-GCM
- Envelope encryption: master KEK encrypts per-namespace DEKs; each namespace encrypted separately
- HMAC-SHA256 tamper detection over the entire store
- Master key: `AGW_MASTER_KEY` env var (cloud) or auto-generated `master.key` file (local)
- Namespaced: `providers.anthropic`, `mcp.github`, `channels.telegram`, etc.
- Auto-migration from legacy `.env` + `mcp-secrets.json` on first boot
- Credentials editable from admin UI (no file editing needed)

### Data Protection
- Exec tool: env allowlist — only safe variables passed to child processes
- Output redaction: 10+ secret patterns stripped from agent responses
- Path traversal protection on all file tools (with symlink check)
- SSRF protection on web_fetch (blocks private IP ranges)
- WebSocket session binding (no cross-session spoofing)
- Broadcast filtered by session key (no data leaks between clients)

### Audit Trail
- Tamper-evident hash chain: `entry_hash = hash(prev_hash + action + details)`
- Events: session.create, tool.execute, tool.denied, mcp.install, auth.login, config.update
- Chain integrity verification function

### Limitations
- SQLite not encrypted at rest (secrets.enc is; SQLite encryption planned via SQLCipher)
- No OAuth2/OIDC SSO
- No PII detection/redaction before LLM calls
- No token budgets or cost kill-switch per user (schema ready, enforcement deferred)
- Prompt injection detection is heuristic (flags, doesn't block)

---

## 9. Admin UI

### Admin Pages (14)

| Group | Page | Purpose |
|-------|------|---------|
| **Configuration** | Dashboard | System overview — health, user count, active users |
| | Personas | Edit persona files (IDENTITY, SOUL, USER, AGENTS) |
| | Providers & Models | Credentials, test, set default/fallback, capabilities |
| | Channels | Enable/disable, configure, monitor Telegram + WhatsApp; manage pending senders |
| | Users | Create/manage users, roles, elevated toggle, sender linking, API key management |
| | Settings | Agent, session, tools, heartbeat, raw JSON |
| | MCP Servers | Install, configure, enable/disable tool servers |
| | Plugins | Plugin management |
| **Operations** | Cron Jobs | Create/edit/delete with multi-target delivery |
| | Sessions | View conversations, messages, delete; filter by user |
| | Scoped Channels | Per-user memory scope viewer |
| | Logs | Live + search + expandable structured entries |
| | Usage (Beta) | Token usage and cost tracking; per-user breakdown |
| | Database | DB type, row counts, SQLite→PostgreSQL migration |

### User Portal (`/my/`) — 4 pages

| Page | Purpose |
|------|---------|
| Dashboard | Personal overview — sessions, usage summary |
| Sessions | View own conversations and messages |
| Usage | Personal token usage and cost tracking |
| Cron | View and manage own cron jobs |

Admin dashboard covers full operational control. User portal provides personal dashboard, sessions, usage, and cron management.

### Design
- SvelteKit SPA with dark theme (warm indigo-black palette)
- Admin nav: two groups (Configuration + Operations) with SVG icons
- Hot-reload for channels (toggle, no restart)
- Inline forms for credentials, capabilities, delivery targets

### Limitations
- No mobile responsive design
- No light theme
- No onboarding wizard
- No command palette (Cmd+K)

---

## 10. Infrastructure

### Stack
- **Runtime**: Node.js 22+ (ES modules, strict TypeScript)
- **Framework**: Fastify 5 (HTTP) + SvelteKit 2 (UI)
- **Database**: SQLite (default) or PostgreSQL — 18 data tables, 16 SQLite + 10 Postgres migrations
- **Monorepo**: pnpm workspaces — 18 packages (`@agw/types`, `@agw/core`, `@agw/agent-core`, `@agw/provider-bridge`, `@agw/tool-platform`, `@agw/tools-common`, `@agw/database`, `@agw/logger`, `@agw/security`, `@agw/memory-engine`, `@agw/plugins`, `@agw/mcp-client`, `@agw/cron`, `@agw/schemas`, `@agw/sandbox`, `@agw/agent-config`, `@agw/extension`, `@agw/ui`)
- **Testing**: 900+ tests (vitest), ~51K lines TypeScript

### Deployment
- Single process, single `start.sh` command
- Docker support (Dockerfile + docker-compose)
- State directory: `~/.agw/` (config, secrets.enc, database, logs, WhatsApp auth)
- Graceful shutdown (channels, scheduler, heartbeat, MCP, memory, DB)
- Process-level crash protection (uncaughtException/unhandledRejection caught)

### Multi-User
- Multiple users per deployment — each with their own sessions, permissions, usage, channel identity
- Admin manages users: create, deactivate, delete, regenerate API keys
- Channel sender linking: Telegram user IDs and WhatsApp numbers mapped to user accounts
- One-click onboarding: pending sender → user account + channel link + allowFrom in one step
- Tool permissions enforced per user: unified DB-driven tool permissions table
- Per-user documents/shared workspace — each user has isolated file workspace
- Tiered exec safety: admin unrestricted, regular users sandboxed
- Soft delete (deactivate/reactivate) and hard delete with confirmation

### Limitations
- Single org per deployment (multi-org: run separate Docker instances)
- SQLite: ~4 concurrent writers (use PostgreSQL for teams or higher concurrency)
- No horizontal scaling
- No zero-downtime restart

---

## 11. System Alerting

4-stage alert pipeline for operational monitoring: Event Detection → State Machine → Dedup/Throttle → Delivery.

### Alert State Machine
- **INACTIVE → PENDING → FIRING → RESOLVED** lifecycle per alert fingerprint
- Sustained-breach threshold: 2 consecutive failures before firing (configurable)
- Asymmetric recovery: 3 consecutive successes before resolving (anti-flap)
- Cooldown: 1h critical, 6h warning — prevents alert fatigue
- Repeat interval: 4h critical, 24h warning for persistent alerts

### Delivery Channels
- **Telegram self-delivery**: alerts sent directly via the bot to admin chat IDs
- **WebSocket banner**: persistent alert bar in admin UI
- **Generic webhook**: HTTP POST with HMAC-SHA256 signature and replay protection (Slack, Discord, PagerDuty)
- Circular dependency guard: WhatsApp disconnect alerts never delivered via WhatsApp

### Monitored Events
- Channel disconnected (WhatsApp, Telegram) — 60s periodic health probes
- Channel auth lost (WhatsApp logged out)
- Provider auth error (401 from LLM API)
- All providers down (fallback chain exhausted)
- Cron consecutive failures (3+ in a row)
- Database backup failures

### Configuration
- Zod-validated config section with per-event overrides
- Enabled/disabled per delivery channel
- Per-event severity, threshold, and routing overrides
- Alert history persisted to database (30-day retention)
- Test endpoint: `POST /api/v1/admin/alerts/test`

---

## 12. Automated Backups

- **Daily automated backups** for both SQLite and PostgreSQL
- SQLite: native `backup()` API → `gateway.db.backup-YYYY-MM-DD`
- PostgreSQL: `pg_dump` with `PGPASSWORD` env var (never in argv) → `gateway.pg.backup-YYYY-MM-DD.dump`
- 7-day retention with automatic rotation
- Backup failures emit system alerts

---

## 13. Thinking Blocks

- Persist and restore Claude's thinking blocks across session reloads
- Thinking blocks serialized to database (migration 015)
- Configurable per channel: show/hide thinking in Telegram, WhatsApp, Web
- Adaptive mode: thinking enabled only for complex queries

---

## 14. Advanced Security

### API Key Security
- HMAC-SHA256 keyed hashing for API keys (not plain SHA-256)
- Lazy migration from legacy hashes on first auth
- Per-IP auth failure rate limiting (20 attempts/minute)

### Media Security
- Signed media URLs with HMAC-SHA256 (time-limited, per-file)
- Media retention: 7-day auto-cleanup

### Secret Redaction
- Span-based redaction engine with 22 pattern types and priority-based overlap resolution
- Handles: API keys (agw, sk-, AKIA, AIza, ghp_, xox-), JWTs, PEM keys, DB URLs, Bearer tokens, OAuth tokens, master keys, Telegram/Brave/Stripe/Slack tokens
- Streaming-safe: holdback buffer + PEM/JWT state machines for token streams
- Key=value catch-all for generic secrets (`password=...`, `token=...`)

### Prompt Injection Defense
- 11 detection patterns (instruction override, role reassignment, prompt extraction, jailbreak, mode switch, context manipulation, encoding evasion)
- Homoglyph normalization (Cyrillic → ASCII) before detection
- 4-layer defense on external tool results: scan → neutralize delimiters → security notice → XML wrapper flags
- Tool result boundary neutralization (prevents `</tool_result>` escape)
- Tool name sanitization for MCP servers

### HTTP Security Headers
- Content-Security-Policy (script, style, font, image, connection restrictions)
- Cross-Origin-Opener-Policy, X-Frame-Options, Referrer-Policy, Permissions-Policy
- Strict-Transport-Security (HSTS) in production

### Observability
- Request trace IDs (AsyncLocalStorage) across all channels: Telegram, WhatsApp, API, WebChat, cron
- Structured pino logging with per-request correlation
- Anthropic prompt caching (system prompt + tool definitions) for input cost reduction

---

## What Makes KairoClaw Different

### vs ChatGPT / Claude.ai
- **Self-hosted**: Complete control, zero vendor lock-in, your data stays local
- **Multi-channel**: Chat via Telegram, WhatsApp, Web — same agent, same memory
- **Tool automation**: File ops, shell exec, web fetch, MCP servers — all built-in
- **Proactive agents**: Cron jobs that run on schedule and deliver to your channels
- **Your subscription**: Use Claude Pro/Max OAuth token — no separate API billing

### vs OpenWebUI / LobeChat / LibreChat
- **Multi-user**: Multiple users on one deployment — each with isolated sessions, permissions, usage tracking, and channel identity. No competitor has this done well.
- **Channel identity linking**: Telegram users and WhatsApp numbers linked to user accounts. One person = one account across all channels.
- **Persistent layered memory**: Profile (permanent) + Sessions (7-day) — not just chat history
- **Smart compaction**: Two-stage (soft + hard), structured summaries with topic status — prevents cross-topic hallucination
- **Multi-provider failover**: Seamless switching between Anthropic, OpenAI, Ollama on errors
- **MCP integration**: Full Model Context Protocol support out-of-box
- **Cron + delivery**: Scheduled AI tasks with multi-channel delivery targets
- **Cost tracking**: Per-call cost estimation and recording, per-user breakdown
- **Audit trail**: Tamper-evident logging of all tool calls and actions
- **RBAC**: Tool-level permissions (allow/deny/confirm per role) + dangerous tool gating
- **Encrypted secrets**: AES-256-GCM envelope encryption for all API keys at rest
