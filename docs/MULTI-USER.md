# Multi-User System

KairoClaw supports multiple users on a single deployment. Each user gets their own isolated workspace, memory, permissions, and channel identity — while sharing the same AI agent, persona, and infrastructure.

---

## Quick Start

### For the admin (you)

1. Deploy KairoClaw → you're the admin
2. Someone messages your bot on Telegram/WhatsApp → they appear in **Channels → Pending**
3. Click **"Add as User"** → creates their account, links their channel, gives them an API key
4. They can now chat on their channel AND the web UI with their own isolated experience

### For users

- Chat via Telegram, WhatsApp, or web — the bot knows who you are
- Your conversations, memory, and files are private to you
- You can view your sessions, usage, and cron jobs at `/my/`

---

## User Roles

| | Admin | Power User | User |
|---|---|---|---|
| **Chat with the bot** | Yes | Yes | Yes |
| **Admin dashboard** (`/admin`) | Full access | No | No |
| **User dashboard** (`/my`) | Redirects to /admin | Yes | Yes |
| **See all sessions** | Yes | Own only | Own only |
| **See all users** | Yes | No | No |
| **Configure channels** | Yes | No | No |
| **Configure providers/models** | Yes | No | No |
| **Install plugins/MCP** | Yes | No | No |
| **Tool permissions** | Full control | N/A | N/A |
| **Shell commands (exec)** | Unrestricted | Sandboxed (`sandbox_exec`) | Denied |
| **Write/create files** | Unrestricted | Scoped | Denied |
| **Edit files** | Unrestricted | Scoped | Denied |
| **Manage cron jobs** | All crons | Own crons | Denied |
| **Manage plugins** | Yes | Denied | Denied |
| **Read files** | All | Own scope + shared | Own scope + shared |
| **Web search/fetch** | Yes | Yes | Yes |
| **Send messages** | Yes | Yes | Yes |
| **Memory search** | All | Own scope + global | Own scope + global |

> **Note:** A `viewer` role also exists in the database schema and permission system (read-only access, all other tools denied by default) but is not currently exposed in the admin UI.

### How to assign roles

- **Admin**: Set `role: admin` when creating user. Full access to everything.
- **Power User**: Set `role: user` + check "Power User" on the Users page. Gets restricted tools with sandboxed access.
- **User**: Set `role: user`. Safe tools only — can chat, search web, read files, but cannot execute commands or write files.

---

## Channel Identity Linking

One person can message from multiple channels — Telegram AND WhatsApp — and it's all linked to one account with one memory.

```
  Telegram user 8606526093 ──┐
                              ├── same user account ── same memory
  WhatsApp +6580961895 ──────┘
```

### How it works

1. Person messages your bot on Telegram → appears in Pending Senders
2. Admin clicks "Add as User" → account created + Telegram linked
3. Same person messages on WhatsApp → appears in Pending again
4. Admin clicks "Link to Existing" → WhatsApp linked to same account
5. Both channels now share one memory profile, one session history

### Onboarding options

| In Channels page | For individuals | For groups |
|---|---|---|
| **"Add as User"** | Creates account + links channel + approves | N/A |
| **"Approve"** | N/A | Approves group for bot access |
| **"Dismiss"** | Ignores sender | Ignores group |

---

## Per-User Workspace

Each user gets their own isolated folder structure. Files created by one user are invisible to others.

```
workspace/
├── IDENTITY.md              Shared bot personality (all users see same bot)
├── SOUL.md                  Shared
├── RULES.md                 Shared
│
├── shared/                  TEAM SPACE — all users can read/write
│   ├── documents/           Team reports, exports, shared files
│   └── media/               Shared images
│
└── scopes/                  PRIVATE — one folder per user
    ├── {admin-uuid}/
    │   ├── documents/       Admin's personal files
    │   ├── media/           Admin's uploads
    │   └── memory/
    │       ├── PROFILE.md   "Prefers concise answers, works at Company X"
    │       └── sessions/    Daily conversation summaries
    │
    ├── {sruthi-uuid}/
    │   ├── documents/       Sruthi's personal files
    │   ├── media/           Sruthi's uploads
    │   └── memory/
    │       ├── PROFILE.md   "Name is Sruthi, interested in cooking"
    │       └── sessions/
    │
    └── group_telegram_.../
        └── memory/          Group conversation memory
            ├── PROFILE.md   "This group discusses project updates"
            └── sessions/
```

### What each user can access

| Path | Admin | User (own) | User (other) |
|---|---|---|---|
| Persona files (IDENTITY.md, etc.) | Read | Read | Read |
| `shared/documents/` | Read/Write | Read/Write | Read/Write |
| `scopes/{my-uuid}/` | Read/Write | Read/Write | — |
| `scopes/{other-uuid}/` | Read/Write | **Blocked** | **Blocked** |
| `scopes/` (directory listing) | Yes | **Blocked** | **Blocked** |

### Personal vs shared files

When a user asks the agent to create a file:
- **Default**: saved to their personal `documents/` folder
- **"Save to shared"**: saved to `shared/documents/` (team-accessible)
- The agent is instructed about this distinction in its system prompt

### Media uploads

A file that arrives with a message is saved in the scope of the conversation it arrived in, the same scope the agent uses for that conversation:
- **Linked user, private chat**: `scopes/{uuid}/media/` (personal, only they can access)
- **Unlinked sender, private chat**: `scopes/{channel}:{senderId}/media/` (that sender's own scope, not team-accessible)
- **Group chat**: `scopes/group_{channel}_{chatId}/media/`, whoever sent the file. Group members do not get that folder through their personal media
- **Web upload**: `scopes/{uuid}/media/` (authenticated by API key)

This applies to Telegram photos, documents and voice notes, WhatsApp images, documents, voice notes and video, and web chat file uploads. Telegram attachments, including photos read inline and album images, are downloaded only after the sender, group and mention checks pass. An album is checked through its captioned item, separately for each sender in each chat. Files get server-generated names, and the agent is told each file's saved path alongside the name the sender gave it. A sender whose first message is a file still gets their initial `USER.md`; group scopes never get one. When the conversation's scope cannot be determined (for example, the account lookup fails), the file is not saved and the agent is told the download failed. Nothing is written to `shared/media/`.

Linking a sender later does not move files already saved in their `{channel}:{senderId}` scope, either when they are linked or when the startup scope migration runs. That migration moves the sender's memory to the account but leaves the `media/` folder in place. It skips a scope entirely, changing nothing, if the old or new scope folder or anything inside the old scope (other than `media/`) is a symlink or not a regular file or folder, or if a destination file is. It follows only links to active accounts in this workspace's tenant. If a sender is linked, unlinked or deactivated while their file message waits to be processed, the turn is refused and the sender is asked to send the file again. This keeps one account's file content out of another account's conversation.

### Files saved to `shared/media/` by earlier versions

Earlier versions saved files from unlinked Telegram and WhatsApp senders, in private chats and in groups, to `shared/media/`. Every user's agent, and the media endpoint, can still read the files in `shared/media/`. Files a linked user sent, including in a group, went to that user's personal scope instead, so only that user and admins could read them. Upgrading does not move or delete them, because the server cannot reliably tell who sent each one.

If you have run Telegram or WhatsApp with unlinked senders:
1. Back up the workspace.
2. List `shared/media/` and identify inbound files. They were saved with timestamp names such as `1718000000000.pdf` or `1718000000000-name.bin`. Compare modification times with the sender's chat history if needed.
3. Move each confirmed inbound file out of `shared/` to a quarantine folder outside the workspace. Only move a file into a specific scope when you are certain who it belongs to.
4. Leave files that were deliberately shared in `shared/media/`.

---

## Tool Permissions

Admin controls which tools each role can use from **Settings → Tool Permissions**.

### Four permission levels

| Level | What happens |
|---|---|
| **Allow** | Tool available to everyone with this role |
| **Power User only** | Only admin + users with Power User flag |
| **Confirm first** | Agent asks user for confirmation before running |
| **Deny** | Tool hidden from agent + blocked at execution |

### Default configuration

| Tool | Default for "User" role |
|---|---|
| `exec` | Admin only |
| `sandbox_exec` | Allow (safe — runs in Docker container) |
| `write_file` | Power User only |
| `edit_file` | Power User only |
| `manage_cron` | Power User only |
| `manage_plugins` | Power User only |
| `image_generate` | Power User only (spends money with the image provider) |
| All other tools (20+) | Allow |

### How to customize

1. Go to **Settings → Tool Permissions**
2. Select role: User
3. Change any tool's dropdown: Allow / Power User only / Confirm first / Deny
4. Click **Save Permissions**
5. Changes apply immediately to all users with that role

### Exec safety modes

| User type | Tool | Exec mode | What's blocked |
|---|---|---|---|
| **Admin** | `exec` + `sandbox_exec` | Unrestricted host + sandbox | Full access to both host and container execution |
| **Power User** | `sandbox_exec` | Docker sandbox | Isolated container. Pre-installed: Node.js 22, Python 3.12, npm, pnpm, pip, git, curl, jq. No host access. |
| **Regular User** | `sandbox_exec` | Docker sandbox | Same sandbox as Power User. Host `exec` denied. |

> **Note:** `sandbox_exec` requires Docker to be running and sandbox enabled in config. If Docker is unavailable, the tool returns an error rather than falling back to host execution.

---

## Cron Jobs

Cron jobs are stored in the database with per-user ownership.

| User type | Can create crons? | Can see? |
|---|---|---|
| **Admin** | Yes (via UI + agent) | All crons in admin page |
| **Power User** | Yes (via agent) | Own crons at `/my/cron` |
| **Regular User** | No (manage_cron denied) | N/A |

When a Power User creates a cron via the agent, it runs with **their permissions** — not admin. Their cron jobs can only use tools they have access to.

---

## User Dashboard (`/my/`)

Non-admin users see a personal dashboard instead of the admin panel:

| Page | What it shows |
|---|---|
| **Dashboard** (`/my/`) | Session count, token usage, cost summary |
| **My Sessions** (`/my/sessions`) | Own chat sessions with message viewer |
| **My Usage** (`/my/usage`) | Token breakdown by model, input/output, cost |
| **My Cron Jobs** (`/my/cron`) | Cron jobs created via the agent |

- **Admin** → chat sidebar shows "Admin Dashboard" → `/admin/` (19 pages)
- **Non-admin** → chat sidebar shows "My Dashboard" → `/my/` (4 pages)

---

## User Management (Admin)

### Users page (`/admin/users`)

| Action | Description |
|---|---|
| **Create user** | Name, email, role, Power User flag. API key shown once. |
| **Edit user** | Change name, email, role, Power User flag |
| **Link sender** | Connect Telegram/WhatsApp identity → shows unlinked sessions to click |
| **Regenerate API key** | Requires typing "REGENERATE" to confirm. Old key invalidated. |
| **Deactivate** | Soft delete — reversible. All access blocked. Sender links removed. |
| **Reactivate** | Restores access |
| **Permanent delete** | Irreversible — sessions preserved for audit, user row deleted |
| **Self-protection** | Cannot deactivate/delete/demote yourself |

### What happens when a user is deactivated

1. All API calls return 403 "Account deactivated"
2. Login returns 403 (key is valid but account disabled)
3. WebSocket auth rejects immediately
4. Channel links removed (can't message via Telegram/WhatsApp)
5. Sessions preserved for audit
6. Reversible — admin can reactivate anytime

---

## Group Chats

Groups (Telegram groups, WhatsApp groups) work differently from individual users:

| Aspect | Individual | Group |
|---|---|---|
| Session ownership | Linked to user account | No owner (user_id = NULL) |
| Memory | Personal (per user UUID) | Shared group memory |
| Tool permissions | Per the user's role | Per the individual sender's role |
| Onboarding | "Add as User" | "Approve" |
| Scope directory | `scopes/{uuid}/` | `scopes/group_{channel}_{chatId}/` |

The bot remembers group context across sessions ("last week we discussed X in this group").

---

## Alert System

Admin-only system alerting that monitors channel health, provider availability, cron failures, and backup status. Alerts follow a state machine: `inactive` -> `pending` -> `firing` -> `resolved`.

### Alert types

| Type | Severity | Triggers when |
|---|---|---|
| `channel.disconnected` | critical | A messaging channel loses connection |
| `channel.auth_lost` | critical | Channel authentication expires or is revoked |
| `provider.auth_error` | critical | LLM provider API key is invalid or expired |
| `provider.all_down` | critical | All configured providers are unreachable |
| `cron.consecutive_failures` | warning | A cron job fails multiple times in a row |
| `system.backup_failed` | warning | Automated database backup fails |
| `system.test` | warning | Manual test alert (for verifying delivery) |

### Delivery channels

| Channel | Description |
|---|---|
| **Telegram** | Sends alert messages to configured admin chat IDs |
| **WebSocket** | Real-time push to connected admin dashboard sessions |
| **Webhook** | HTTP POST to configured URLs with HMAC signature |

### Configuration

Alerts are configured in the main config under `alerts`:

- `enabled` — master on/off switch
- `delivery.telegram` / `delivery.websocket` / `delivery.webhook` — per-channel enable + targets
- `thresholds.failureThreshold` — failures before firing (default: configurable per event type)
- `thresholds.recoveryThreshold` — consecutive successes before resolving
- `timing` — group wait, cooldowns, repeat intervals, resolution delay
- `events` — per-event-type overrides for severity, thresholds, and delivery routing

### Behavior

- **Deduplication**: alerts are fingerprinted by type + labels (SHA-256 hash), so the same failure does not create duplicate alerts
- **Cooldown**: after notifying, repeat notifications are rate-limited (configurable per severity)
- **Auto-resolve**: when the underlying condition clears (enough consecutive successes), the alert transitions to resolved and sends a recovery notification
- **Circular delivery prevention**: a `channel.disconnected` alert for Telegram will not attempt delivery via Telegram
- **Persistence**: alert history is stored in the database (`alert_history` table) with configurable retention cleanup

### Access control

| Role | Can view alerts? | Receives notifications? |
|---|---|---|
| **Admin** | Yes (via dashboard + delivery channels) | Yes |
| **Power User** | No | No |
| **Regular User** | No | No |

---

## Admin Pages

The admin dashboard has 19 pages (non-admin users see the 4-page user portal instead):

| Page | Route | Description |
|---|---|---|
| **Dashboard** | `/admin/` | System overview — sessions, users, token usage |
| **Channels** | `/admin/channels` | Pending senders, approved channels, group management |
| **Cron Jobs** | `/admin/cron` | All scheduled jobs across all users |
| **Database** | `/admin/database` | Database info, backups, maintenance |
| **Extension** | `/admin/extension` | Chrome extension remote browser bridge config |
| **Logs** | `/admin/logs` | Structured log viewer with filtering |
| **MCP** | `/admin/mcp` | MCP server connections and tool discovery |
| **Model** | `/admin/model` | Model configuration and defaults |
| **Personas** | `/admin/personas` | Bot personality files (IDENTITY.md, SOUL.md, RULES.md) |
| **Plugins** | `/admin/plugins` | Plugin installation and management |
| **Progress** | `/admin/progress` | Real-time tool execution progress bus |
| **Providers** | `/admin/providers` | LLM provider configuration and failover |
| **Scoped Channels** | `/admin/scoped-channels` | Per-user channel identity mappings |
| **Sessions** | `/admin/sessions` | All chat sessions across all users |
| **Settings** | `/admin/settings` | Tool permissions, system config |
| **Tasks** | `/admin/tasks` | Background task monitoring |
| **Usage** | `/admin/usage` | Token usage and cost tracking |
| **Users** | `/admin/users` | User CRUD, role assignment, API key management |
| **WhatsApp** | `/admin/whatsapp` | WhatsApp connection status and QR pairing |

---

## Security Summary

| Layer | What it does |
|---|---|
| **API key auth** | SHA-256 hashed, per-user, shown once |
| **Active check** | Deactivated users blocked at middleware + WebSocket + login |
| **Admin guard** | Non-admin redirected from `/admin/*` pages |
| **scopedSafePath** | File tools enforce per-user scope boundaries |
| **Exec sandboxing** | Admin=unrestricted `exec`, Power User=Docker `sandbox_exec`, User=denied |
| **Memory isolation** | Search returns only own scope + global memory |
| **Tool permissions** | DB-driven, double-enforced (prompt + execution), admin-configurable |
| **Output redaction** | API keys, tokens, secrets auto-stripped from agent responses |
| **Audit trail** | Every tool call logged with tamper-evident hash chain |
| **System alerting** | Channel health, provider errors, cron failures — admin-only via Telegram/WebSocket/webhook |

---

## Migration from Single-User

If upgrading from a single-user deployment:

1. **Database**: Migrations run automatically on startup (SQLite 008-010, Postgres 002-004)
2. **Documents**: `documents/` and `media/` auto-migrate to `shared/` on first startup
3. **Cron jobs**: `cron-jobs.json` auto-migrates to database, file renamed to `.migrated`
4. **Scopes**: Old `channel:senderId` scopes auto-migrate to user UUID scopes when senders are linked to an active account in the same tenant. Inbound files in the old scope's `media/` folder stay where they are
5. **Existing admin**: Keeps working — `active=1`, `elevated=0` defaults are safe
6. **No downtime**: All migrations are non-destructive and run on startup
