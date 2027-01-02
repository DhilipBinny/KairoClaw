# Channels — Features & Constraints

KairoClaw supports four messaging channels: **Web Chat**, **Telegram**, **WhatsApp**, and **REST API**. Each channel connects to the same AI agent — same tools, same memory, same persona.

---

## Web Chat

**Type:** Built-in, always available
**Protocol:** WebSocket (`/ws`)

### Features
- Real-time streaming responses
- Session management (create, switch, delete)
- Tool call visualization with collapsible details
- Markdown rendering with syntax highlighting
- Image support (paste/upload)
- File upload (PDF, documents, audio, video — via attach button)
- Multi-session support
- Stopping: the Stop button cancels the reply it belongs to, including one still waiting its turn (it then never runs). Typing `/stop` (text alone, no attachments) stops the reply running in that chat from any other tab or device signed in to the same account, without waiting behind it; the answer (`Stopping…` or `No active generation.`) is shown but not stored. The tab running the reply keeps its composer locked until it ends, so use the Stop button there. A stop that arrives once the reply is being saved finds nothing to stop, and the reply completes normally. Files a stopped reply produced are not delivered.
- Model picker in the chat header: Auto (routing or the primary model) or one of the configured chat models, per chat. It stores the same choice as `/model`, so either can change it and both show the result. A new chat keeps the pick until its first message, which stores it. Every message carries the model the picker showed; if the chat's model changed meanwhile (another tab, an expired session, the Model Choice setting tightened), the message is refused before anything is sent to a model and given back to you, so a reply never runs on a model you did not see. The exception is a model the administrator fixed in routing, which applies whatever the picker showed. The picker is disabled while a reply runs, and sending waits while a change is saved. Models whose provider has no credentials are shown as unavailable; models two providers serve under the same name show their provider. The shared gateway token sees no picker, the picker is locked on chats the account does not own, and read-only views show none. It is hidden when the administrator fixed the model, and for accounts the **Model Choice** setting does not let choose (see below).

### Constraints
- Authenticated via API key (each user has their own key)
- No mobile app — browser only
- Sessions are per-browser (localStorage)

### Setup
No setup needed. Available at `http://localhost:18181` after starting the server.

---

## Telegram

**Type:** Bot account (separate from personal Telegram)
**Protocol:** Grammy library, long-polling
**Account:** Dedicated bot via [@BotFather](https://t.me/BotFather)

### Features
- Direct messages (1:1 with the bot)
- Group chat support (configurable)
- Mention detection (`@botname` or reply-to-bot)
- Text, photo, and document messages
- AI-generated image sending (inline from agent responses)
- Allow-list filtering by user/group ID
- Hot-reload — enable/disable from admin UI without restart
- Stopping: a typed `/stop` stops the reply running in that chat at once, without waiting behind it. `/stop@botname` works only when it names this bot, and `@botname /stop` also works (useful in groups that require a mention). In a group it stops only a reply the same member asked for; a message sent on behalf of the group (an anonymous admin or a linked channel) cannot stop any reply. A caption or voice transcript reading `/stop` is an ordinary message, and text sent with images is never a command. The bot keeps reading messages while a reply runs; replies are delivered in the order the messages arrived, and an album is handled before a message sent right after it. Turning the channel off (or changing its settings) accepts no new messages, waits up to 5 seconds for replies under way, then stops the rest

### Configuration (Admin UI → Channels)

| Setting | Default | Description |
|---------|---------|-------------|
| Enabled | Off | Start/stop the bot |
| Bot Token | — | From [@BotFather](https://t.me/BotFather). Saved to secrets store. |
| Groups Enabled | On | Whether the bot responds in group chats |
| Require Mention | On | In groups, only respond when @mentioned or replied to |
| Allowed Groups | [] (all) | Group chat IDs. Empty = all groups allowed. |
| Allow From | [] (all) | User IDs that can interact. Empty = no restriction. |

### Scenarios

| Scenario | Works? | Notes |
|----------|--------|-------|
| DM the bot | Yes | Send any message, bot responds |
| Add bot to group as admin | Yes | Bot joins, listens for mentions |
| Group: @mention the bot | Yes | Bot responds to the message |
| Group: reply to bot's message | Yes | Bot responds to the reply |
| Group: regular message (no mention) | No (default) | Ignored when Require Mention = On |
| Multiple groups | Yes | Each group is an independent session |
| Send images to bot | Yes | Converted to base64, sent to vision-capable models |

### Constraints
- Bot cannot initiate conversations (Telegram restriction)
- Bot token is permanent — regenerating via BotFather disconnects KairoClaw
- Rate limits apply (Telegram's global limits, not KairoClaw's)
- Bot sees all group messages but only processes mentions (when Require Mention = On)

### Setup
1. Message [@BotFather](https://t.me/BotFather) on Telegram → `/newbot` → get token
2. Admin UI → Channels → Telegram → Set Token → paste token → Save
3. Toggle Enabled → On
4. Message your bot on Telegram

---

## WhatsApp

**Type:** Linked device (piggybacks on a personal WhatsApp account)
**Protocol:** Baileys library (unofficial WhatsApp Web protocol)
**Account:** Your existing phone number — NOT a separate bot account

### Features
- Direct messages (1:1)
- Group chat support (configurable)
- Mention detection (`@phone` or quote-reply)
- Text, image, document, voice, and video messages
- Quoted replies passed to the agent as reference context (see below)
- Read receipts (configurable)
- QR code pairing from admin UI
- Auto-reconnect with exponential backoff
- LID-to-phone resolution (WhatsApp's linked identity system)
- Allow-list filtering by phone number
- Stopping: a typed `/stop` stops the reply running in that chat at once, without waiting behind it, including a reply to a message that arrived under the sender's linked identity (LID) when it maps to their number. In groups that require a mention, send `@<bot number> /stop` or reply to one of the assistant's messages with `/stop`. In a group it stops only a reply the same member asked for; a group message that names no sender cannot stop any reply. A caption or voice transcript reading `/stop` is an ordinary message, and text sent with images is never a command. Messages are read while a reply runs; replies are delivered in the order the messages arrived, to the address each came from, and images still being collected are handled before a message sent right after them. Turning the channel off accepts no new messages, waits up to 5 seconds for replies under way (over the still-open connection), then stops the rest
- Hot-reload — enable/disable from admin UI without restart

### Configuration (Admin UI → Channels)

| Setting | Default | Description |
|---------|---------|-------------|
| Enabled | Off | Start/stop the WhatsApp connection |
| Groups Enabled | On | Whether the bot responds in group chats |
| Require Mention | On | In groups, only respond when @mentioned or replied to |
| Allowed Groups | [] (all) | Group JIDs. Empty = all groups allowed. |
| Read Receipts | On | Send blue ticks when bot reads a message |
| Allow From | [] (all) | Phone numbers (e.g., `1234567890`). Empty = no restriction. |

### Scenarios

| Scenario | Works? | Notes |
|----------|--------|-------|
| Someone DMs your number | Yes | Bot auto-responds if sender is in Allow From |
| You DM yourself | No | Messages from self (`fromMe`) are ignored |
| Group: someone @mentions you | Yes | Bot responds to the message |
| Group: someone quote-replies to you | Yes | Bot responds |
| Group: regular message (no mention) | No (default) | Ignored when Require Mention = On |
| Send images to bot | Yes | Converted to base64 for vision models |
| Send documents | Yes | Downloaded to workspace, path shared with agent |
| Send voice messages | Yes | Downloaded to workspace as .ogg file |
| Reply to an earlier message | Yes | The quoted message is shown to the agent as reference (see Quoted Replies) |

### Quoted Replies

When someone replies to an earlier message, the agent sees what was quoted, marked as reference material rather than instructions from the current sender.

- **What is passed:** the quoted text or caption, and the quoted image when there is one (a photo, or an image sent as a document). Voice messages and stickers appear as a fixed label; videos contribute only their caption. Contacts, locations, polls, file names and URLs are not passed as fallback text.
- **Safety:** quoted text is sanitised, cut to 1,000 characters and screened for prompt injection. Text that would be rejected if sent directly is withheld. The quote is never merged into the sender's own message.
- **Images:** at most one quoted image, up to 10 MB, downloaded within 30 seconds. The size is checked while downloading and the content must be a real supported image. If the download fails, the quoted text is still passed. The quoted image goes to the model ahead of any image the sender attached now; it is not saved as the sender's upload.
- **Who sent it:** the quote is attributed to the assistant only when the quoted sender's phone number matches the connected account, or their linked identity (LID) is the account's own or has a known mapping to its number. The same rule decides whether a group reply counts as addressing the assistant. Because the assistant uses your number, this includes messages you typed yourself from the phone. A sender quoting their own message is shown with their display name; anyone else is shown as "someone".
- **Not passed:** view-once media (including its caption, at any wrapper depth; a view-once message sent to the assistant is ignored altogether), replies nested inside the quoted message, and quotes on messages the channel ignores (senders outside Allow From, group messages that do not address the assistant, rejected input).
- **Storage:** conversation history and memory keep only what the sender wrote. The opt-in prompt recorder logs the quote along with the rest of each model request.

### Critical Constraints

| Constraint | Impact |
|------------|--------|
| **Bot IS your phone number** | People messaging you don't know they're talking to AI. The bot responds AS you. |
| **No separate bot account** | Unlike Telegram, there's no isolated bot identity. All messages to your number are intercepted. |
| **Concurrent usage** | Your phone app still works, but bot may respond before you do. Causes confusion with double replies. |
| **Unofficial protocol** | Baileys is reverse-engineered WhatsApp Web. Can break when WhatsApp updates their protocol. |
| **Protocol version** | On each connect the client revision is read from `web.whatsapp.com`. If that fails, the Baileys default is used and the log says `could not confirm live protocol version`. A `405: Connection Failure` with no QR code means the revision is outdated. |
| **Rate limits** | WhatsApp aggressively rate-limits automated messaging. High volume will get your number temporarily banned. |
| **Session persistence** | Credentials saved in `~/.agw/whatsapp/`. Survives restarts. Must unpair + re-scan QR to reset. |
| **Linked device expiry** | WhatsApp linked devices expire if the phone is offline for ~14 days. Must re-scan QR. |

### Recommended Setup

**Option A: Dedicated SIM (Recommended)**
- Use a separate phone number with a cheap SIM/eSIM
- Install WhatsApp on a secondary device or tablet
- Scan QR from admin UI
- Your personal WhatsApp is completely unaffected

**Option B: Personal number with strict Allow From**
- Set `allowFrom` to only specific numbers you trust
- Everyone else is silently ignored
- But allowed numbers will see bot responses as coming from "you"

**Option C: Group-only mode**
- Set `allowFrom: ["0"]` (a dummy value no real sender matches — blocks all DMs)
- **Do NOT use `allowFrom: []`** — an empty array means allow ALL, not block all
- Set `Groups Enabled: On`
- Bot only responds in groups when @mentioned
- Your DMs remain untouched

### Setup
1. Admin UI → Channels → WhatsApp → Toggle Enabled → On
2. QR code appears on the Channels page
3. On your phone: WhatsApp → Settings → Linked Devices → Link a Device → Scan QR
4. Status changes to "Connected" with phone number displayed
5. Configure Allow From with trusted phone numbers

---

## REST API

**Type:** HTTP endpoints for programmatic access
**Protocol:** REST (JSON over HTTP)
**File:** `packages/core/src/channels/api.ts`

### Endpoints

| Endpoint | Method | Response | Description |
|----------|--------|----------|-------------|
| `/api/v1/chat` | POST | SSE stream | Streaming chat — tokens sent as Server-Sent Events |
| `/api/v1/chat/sync` | POST | JSON | Blocking chat — waits for full response, returns JSON |

### Auth

All requests require a Bearer token (API key) in the `Authorization` header:

```
Authorization: Bearer <your-api-key>
```

### Request body

| Field | Required | Description |
|-------|----------|-------------|
| `message` | yes | The message text, up to 50,000 characters after cleanup. Longer messages are refused, not cut. |
| `sessionId` | no | Conversation to continue. Omit it for the account's default conversation (`api:<accountId>`). Send your own key (letters, digits, `_`, `-`, `.`; up to 64 characters) to keep a separate conversation; it becomes `api:<accountId>:<key>`. An id returned earlier is also accepted. Ids of other accounts and anything else are refused with 400. |
| `model` | no | Model for this one message. It must be one of the configured models (primary, fallbacks, routing models) with a reachable provider, or the request is refused with 400. The key's account must be allowed to choose a model by the **Model Choice** setting, or the request is refused with 403 (before a stream opens). While the administrator has fixed the model, only that model may be named (anything else is refused with 400). It outranks the conversation's `/model` choice and inline tiers such as `@opus`. It does not change the conversation's stored choice. |

All three fields must be JSON strings; numbers and arrays are refused rather than converted. Refusals happen before any stream event is sent.

Requests on the same conversation run one at a time, in the order they arrived. When a request reaches the front of that queue, its API key and model are checked again: a request whose key was revoked or replaced, or whose account was deactivated, while it waited is refused (401). So is one whose model stopped being available (400). A request is never moved to a different model because its own became unavailable.

Slash commands such as `/status` or `/compact` ignore `model`. `/compact` summarizes with the conversation's own model.

### Stopping a reply

Send `/stop` as the message, to either endpoint, with the same `sessionId` as the running request. It does not queue: it stops that conversation's running reply at once and answers `Stopping…`, or `No active generation.` when nothing is running there (or the reply is already stopping). It stops only replies started by the same account, and the API key is checked again before it acts (401 if it is no longer valid). Closing the connection also stops the request: a running reply is cancelled, and a request still waiting in the queue never runs. A stopped reply's response (if the client is still connected) carries `aborted: true` and the text written before it stopped, without files. A stop during a history summary leaves the history as it was. Work a tool already finished is not undone.

Upgrading from a version that ignored `sessionId` and `model`: requests that send neither keep using the account's default conversation. A `sessionId` now selects its own conversation (or is refused with 400), and a `model` now applies to the message (or is refused with 400 or 403), which can change its cost.

Named conversations keep separate histories, but they share the account's memory, files and spending limits. Conversations run in parallel, and a spending limit is checked against spend already recorded, so parallel turns close to a limit can go slightly over it.

### Response

The sync response and the stream's final `done` event include `sessionId` (send it back to continue), and `aborted: true` when the reply was stopped. When a model produced the reply they also include `model`: the model that answered, after any failover. Replies that need no model, such as `/status`, leave `model` out. Server errors return a generic message.

### Features
- Streaming responses (SSE) and synchronous responses (blocking JSON)
- Tool calls (agent tools are available through the API)
- Several conversations per account through `sessionId` keys

### Constraints
- No group chat concept — every conversation belongs to the calling account
- No push notifications — client must poll or hold an SSE connection open

---

## Reply Attachments (Telegram and WhatsApp)

Live replies and scheduled (cron) delivery send files the same way.

- **Where attachments come from:** only the files a tool attached to the turn, such as `image_generate`, `send_file`, a browser screenshot or an HTTP plugin's saved media. A reply with no text but an attachment is delivered.
- **Which files may be sent:** a regular file anywhere inside the folder of the conversation the turn ran in (`scopes/<scope>/`, sub-folders included), or a server-issued `<uuid>.<ext>` file in the media store (`<state dir>/media/`). A group conversation uses the group's folder, even when the sender is an admin. Everything else is refused and no bytes are sent: another user's or group's folder, `shared/`, the workspace root, any path through a symlinked file or folder, hard-linked files, files over 50 MB, and files elsewhere. The same check runs when a tool attaches the file, when `send_file` is called (it returns an error right away) and again when the bytes are read for sending.
- **Text references never send files (compatibility change):** earlier versions sent any workspace file named in a markdown image or file link in the reply text (for example `![chart](reports/chart.png)`). That no longer happens. Simple markdown links and images (`[text](target)`, `![alt](target)`) whose target is not an `http(s)` or `mailto:` link are removed from the text, whatever the file type and even when the path has spaces (including `/api/v1/media/...` URLs). Other ways of writing a local reference, such as a bare path, are left as text. Web links and web images stay. To send a file, the agent uses `send_file` on a file in the conversation's folder, or a tool that attaches its output.
- **Captions:** the reply text goes as the caption of the first attachment that can show one. Telegram shows captions on every media type. WhatsApp shows them on images, videos and documents, not on voice notes or audio, so the caption moves to the next attachment or is sent as a text message. Text past 1,024 characters follows as messages.
- **Failures:** when no attachment can be delivered, the cleaned reply text is sent. If there is none, a short notice says the attachment could not be sent. File paths are never sent as text.
- **Scheduled recipients:** scheduled output to Telegram or WhatsApp must name an explicit recipient (the delivery target's `to`). It is checked before the outbound policy and never falls back to the chat that was active last. A job without one is refused: the server log records a configuration error, and the job's delivery status shows the delivery failed.

### Operator impact

- **System jobs without a conversation scope** (cron jobs owned by no user) have no folder of their own, so they can no longer attach files from `shared/` or generated files saved outside a scope. Give the job an owner, or have the tool write into the owner's folder. HTTP plugin media in the media store still sends.
- **Browser screenshots** are saved in the conversation's own `media/` folder (the group's in a group chat), never in `shared/media/`. A turn without a scope cannot save a screenshot.
- **Links in older replies** that pointed at workspace files in simple markdown form are removed from the text. Nothing is backfilled.

---

## Channel Comparison

| Feature | Web Chat | Telegram | WhatsApp | API |
|---------|----------|----------|----------|-----|
| Setup complexity | None | Easy (BotFather) | Medium (QR pairing) | None (built-in) |
| Separate bot account | N/A | Yes | No (uses your number) | N/A |
| Group support | No | Yes | Yes | No |
| Image input | Yes | Yes | Yes | Yes (base64) |
| Image output | Markdown | Yes (native photo) | Yes (native photo) | Base64/URL |
| Voice messages | No | Yes | Yes (saved to disk) | No |
| Documents | Yes (file upload) | Yes | Yes (saved to disk) | Yes (attachment) |
| PDF analysis | Yes (via read_pdf) | Yes (via read_pdf) | Yes (via read_pdf) | Yes (via read_pdf) |
| Allow-list (users) | No (API key auth) | By user ID | By phone number | API key auth |
| Allow-list (groups) | N/A | By group chat ID | By group JID | N/A |
| Per-user memory | Yes (scoped by user account) | Yes (scoped) | Yes (scoped) | Yes (scoped by key) |
| Hot-reload | N/A | Yes | Yes | N/A |
| Read receipts | N/A | N/A | Configurable | N/A |
| Mention in groups | N/A | @botname or reply | @phone or reply | N/A |
| Protocol | WebSocket | Official Bot API | Unofficial (Baileys) | REST (HTTP) |
| Reliability | High | High | Medium (protocol changes) | High |
| Rate limits | None (self-hosted) | Telegram limits | Aggressive WhatsApp limits | Configurable |
| Typed `/stop` | Yes (other tabs; Stop button in the running tab) | Yes | Yes | Yes |

---

## Sender & Group Discovery

Users AND groups are tracked in a bounded `pending_senders` table for admin approval. This enables zero-friction onboarding for both individual users and group chats.

### Design Constraints

| Constraint | Value | Rationale |
|------------|-------|-----------|
| `seen` rows (discovery) | **5 per channel** | For initial onboarding. Oldest evicted when full. |
| `pending` rows (rejected) | **20 per channel** | Ongoing approval queue. Oldest evicted when full. Prevents unbounded growth. |
| Data stored | **Metadata only** | sender ID, name, channel, timestamps, message count. No message content stored. |
| Total max rows | **50** | 5 seen + 20 pending per channel, 2 channels. Fixed ceiling regardless of traffic. |
| Already approved/rejected | **Skipped** | Once approved or rejected, senders are not re-recorded. |

### How It Works

| Allowlist state | Sender/Group outcome | Recorded as | UI section |
|-----------------|---------------------|-------------|------------|
| Empty (allow all) | Bot responds | `seen` | Discovered |
| Has entries, sender matches | Bot responds | Not recorded | — |
| Has entries, sender doesn't match | Bot ignores | `pending` | Pending Approvals |

Groups and individuals share the same `pending_senders` table. The admin UI shows a **"Group"** badge next to group entries.

### Individual Onboarding

1. Deploy with empty allowlist → bot allows everyone
2. Message your bot → you appear in "Discovered" on Channels page
3. Click "Approve" → your ID added to `allowFrom`, bot now restricted
4. Anyone else who messages → silently rejected, appears in "Pending"
5. Approve or reject from the admin UI
6. **Telegram**: Use `/myid` to discover your user ID

### Group Onboarding

1. Add bot to a group → group appears in "Discovered" or "Pending" on Channels page
2. Admin clicks "Approve" → group ID added to `groupAllowFrom` (not `allowFrom`)
3. Bot starts responding in that group
4. **Telegram**: Use `/groupid` in a group to discover the group's chat ID

### Approval Routing

The approve endpoint automatically detects groups vs individuals:
- **Telegram groups**: sender_id starts with `-` (negative number) → routes to `groupAllowFrom`
- **WhatsApp groups**: sender_id ends with `@g.us` → routes to `groupAllowFrom`
- **Individuals**: routes to `allowFrom`

### Bot Commands (Telegram)

| Command | Where | Description | In setMyCommands? |
|---------|-------|-------------|-------------------|
| `/start` | DM | Welcome message | Yes |
| `/new` | DM / Group | Start a new session | Yes |
| `/status` | DM / Group | Show current session info | Yes |
| `/compact` | DM / Group | Compact conversation history | Yes |
| `/help` | DM | List commands | Yes |
| `/myid` | DM | Show your user ID + allowlist instructions | Yes |
| `/groupid` | Group | Show group chat ID + allowlist instructions | Yes |
| `/model` | DM / Group | Show or switch this chat's model; `/model auto` clears the choice. Changing it needs a linked account (a linked admin in groups) whose role the **Model Choice** setting allows; others see the current model only | No (not registered) |

### Abuse Scenario (1M bots hitting your endpoint)

- Each unique rejected sender = 1 row, but table capped at 20 pending per channel
- 21st sender evicts the oldest row → table never grows past 20
- Bot silently ignores all rejected senders — no response, no resource consumption beyond the allowlist check
- Messages are NOT stored or processed

---

## Cron Job Delivery

Cron jobs can deliver results to any channel. Configure delivery targets per job:

```json
{
  "delivery": {
    "mode": "announce",
    "targets": [
      { "channel": "telegram", "to": "-1001234567890" },
      { "channel": "whatsapp", "to": "1234567890@s.whatsapp.net" },
      { "channel": "web" }
    ]
  }
}
```

- **Telegram `to`**: Chat ID (negative for groups, positive for DMs)
- **WhatsApp `to`**: Phone number in JID format (`phone@s.whatsapp.net`)
- **Web**: No `to` needed — broadcasts to all connected web clients
- Multiple targets per channel supported (e.g., two Telegram groups)

## Model Choice

**Admin → Settings → Model Choice** (`agent.modelChoice`) decides who may choose a chat's model: the web chat's picker, `/model`, inline tiers such as `@opus` (while routing is on) and the REST API's `model` field.

| Setting | Who may choose |
|---------|----------------|
| Nobody (`off`) | No one, admins included. Every chat runs on Auto: routing, or the primary model when routing is off. |
| Admins only (`admin_only`, default) | Admins, for their own private chats. |
| Admins and users (`all`) | Admins and users, for their own private chats. |

- Only configured models can be chosen (primary, fallbacks, routing models). Viewers, unlinked senders and the shared gateway token never can.
- In a group only a linked admin account can set the group's model, in either enabled setting; the choice then applies to everyone in the group. With **Nobody**, group choices are paused too.
- Someone who may not choose sees the current model with `/model`, gets "Model choice is managed by the workspace administrator" when trying to change it, and sees no picker in web chat. An inline tier from them is refused before anything is sent to a model.
- Tightening the setting pauses choices already saved (the chat runs on Auto and `/model` and `/status` say the choice is paused); loosening it again restores them. Nothing is deleted.
- An administrator's force model (routing on) still overrides everything and hides the picker.
- Scheduled jobs: an inline tier in a job owned by an account follows that account's current role (checked each time the job runs). The system's own jobs are not affected.
- This controls who may ask for a model, not spending: Auto and fallback can still use any configured model, and budgets and personal caps apply to every reply. To keep an expensive model out entirely, remove it from the primary, fallback and routing models.
- Installs upgrading from a version without this setting get **Admins only**: users who used `/model`, inline tiers or the REST `model` field lose that until an admin chooses **Admins and users**.
- A group model saved before upgrading (when any member could set one) is ignored. A linked admin can keep it by running `/model <model>` in the group once.
