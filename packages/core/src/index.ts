import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
async function hasBinary(cmd: string): Promise<boolean> {
  try { await execFileAsync('which', [cmd], { timeout: 3000 }); return true; } catch { return false; }
}
import type { InboundMessage, AgentCallbacks, AgentResult } from '@agw/types';
import type { Logger } from 'pino';
import { loadConfig, CONFIG_PATH } from './config/loader.js';
import { clearCredentialEnv } from './config/credential-env.js';
import { databaseUrlFromEnv } from './config/bootstrap-env.js';
import { createDatabase, runMigrations } from './db/index.js';
import { seedDatabase } from './db/seed.js';
import { migrateV1Data, migrateDbMcpToConfig } from './db/migrate-v1.js';
import { createServer } from './server.js';
import { authPlugin, requireRole } from './auth/middleware.js';
import { resolvePrincipal } from './auth/principal.js';
import { resolveTurnAccount } from './auth/turn-account.js';
import { ProviderRegistry } from './providers/registry.js';
import { ToolRegistry } from './tools/registry.js';
import { builtinTools, setDesktopManager } from './tools/builtin/index.js';
import { setMemorySystem, setSandboxManager } from '@agw/tools-common';
import { ContainerManager, isDockerAvailable, imageExists } from '@agw/sandbox';
import { MemorySystem } from './memory/index.js';
import { MCPBridge } from './mcp/bridge.js';
import { registerAllPlugins, reloadPlugins, loadPlugins } from './plugins/index.js';
import { MediaStore } from './media/store.js';
import { createMediaUrlSigner, deriveMediaSigningKey } from './media/signing.js';
import { setApiKeyPepper, deriveApiKeyPepper, isCredentialCurrent } from './auth/keys.js';
import { SecretsStore } from './secrets/store.js';
import { migrateToSecretsStore } from './secrets/migrate.js';
import { resolveMasterKey } from './secrets/crypto.js';
import { runAgent } from './agent/loop.js';
import { triggerSessionEndExtraction } from './agent/session-end-extraction.js';
import { FileStateTracker } from './agent/file-state.js';
import { ProgressBus, ResultBudget, LoopDetector, ResultStorage } from '@agw/tool-platform';
import { backgroundTaskRegistry } from './agent/background-task-registry.js';
import { SessionRepository } from './db/repositories/session.js';
import { ensureScopeDir, migrateScopesToUserUUID, migrateToSharedDir, setTokenEstimatorLogger } from '@agw/memory-engine';
import { setMessagesLogger, setPromptLogger, isModelUsable, roleMayChooseModel } from '@agw/agent-core';
import { CronScheduler } from './cron/scheduler.js';
import { loadCronOutputHistory, saveCronOutput, createRecordThemeTool } from './cron/output-history.js';
import { ALERT_TYPES } from '@agw/types';
import { AlertManager } from './alerts/index.js';
import { WebSocketAlertChannel } from './alerts/channels/websocket.js';
import { TelegramAlertChannel } from './alerts/channels/telegram.js';
import { WebhookAlertChannel } from './alerts/channels/webhook.js';
import { ChannelHealthProbe } from './alerts/health/channel-probe.js';
import { broadcastToWeb, broadcastToUser, broadcastToAdmins, stopWebchatCleanup } from './channels/webchat.js';
import { createTelegramChannel } from './channels/telegram.js';
import type { TelegramChannelInstance } from './channels/telegram.js';
import { createWhatsAppChannel } from './channels/whatsapp.js';
import type { WhatsAppChannelInstance } from './channels/whatsapp.js';
import type { AgentRunner } from './channels/types.js';
import { checkOutboundAllowed } from './security/outbound.js';
import { createScheduledDeliverer } from './cron/scheduled-delivery.js';
import { migrateOutboundAllowlist } from './security/migrate-outbound.js';
import { createModuleLogger, toAgwLogger, withTraceIdAsync } from './observability/logger.js';
import { isGroupChatId, isSessionExpired } from './agent/session-lifecycle.js';
import { gateTurnScope } from './agent/conversation-scope.js';
import { sessionCreationMetadata, sessionRollover, type SessionRollover } from './agent/session-handoff.js';
import { checkBudget } from './agent/budget.js';
import { createRecordingCaller, type RecordingDependencies } from './usage/recording.js';
import { UsageRepository } from './db/repositories/usage.js';

// Wire loggers for extracted packages that added setters in PR #120
const _bootLog = createModuleLogger('system');
const _agentLog = createModuleLogger('agent');
setMessagesLogger(toAgwLogger(_agentLog));
setPromptLogger(toAgwLogger(_agentLog));
setTokenEstimatorLogger(toAgwLogger(_agentLog));

// Routes
import { registerHealthRoutes } from './routes/health.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerSetupRoutes } from './routes/setup.js';
import { issueBootSetupToken } from './auth/setup-boot.js';
import { registerSessionRoutes } from './routes/sessions.js';
import { registerConfigRoutes } from './routes/config.js';
import { registerUsageRoutes } from './routes/usage.js';
import { registerCompatibleProviderRoutes } from './routes/compatible-providers.js';
import { registerLogRoutes } from './routes/logs.js';
import { registerProgressRoutes } from './routes/progress.js';
import { registerBackgroundTaskRoutes } from './routes/background-tasks.js';
import { registerAuditRoutes } from './routes/audit.js';
import { registerMCPRoutes } from './routes/mcp.js';
import { chatRoutes } from './routes/chat.js';
import { modelChoiceRefusal } from './channels/api.js';
import { routingTierMemory } from './agent/routing-memory.js';
import { explicitModelChoiceRefusal } from './agent/private-actor.js';
import { registerSandboxRoutes } from './routes/sandbox.js';
import { registerDesktopRoutes } from './routes/desktop.js';
import { registerWorkspaceRoutes } from './routes/workspace.js';
import { registerCronRoutes } from './routes/cron.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerImageGenerationRoutes } from './routes/image-generation.js';
import { registerDatabaseRoutes } from './routes/database.js';
import { registerMediaRoutes } from './routes/media.js';
import { registerWhatsAppRoutes } from './routes/whatsapp.js';
import { registerChannelRoutes } from './routes/channels.js';
import { registerUserRoutes } from './routes/users.js';
import { webchatPlugin } from './channels/webchat.js';
import { ActiveTurns } from './channels/active-turns.js';
import { checkExpectedModel, withModelChoice } from './channels/webchat-model.js';
import { AuditService } from './security/audit.js';
import { API_ACCOUNT_UNAVAILABLE_TEXT, MODEL_CHOICE_CONFIG_PATH, WEBCHAT_MODEL_CHANGED_MESSAGE, CRON_CHAT_PREFIX, DAILY_INTERVAL_MS, IMAGE_GEN_TOOL_NAME, SQLITE_BACKUP_RETENTION, SQLITE_BACKUP_STARTUP_DELAY_MS } from './constants.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const monorepoRoot = path.resolve(__dirname, '..', '..', '..');
const flatRoot = path.resolve(__dirname, '..');
const projectRoot = fs.existsSync(path.join(monorepoRoot, 'packages', 'ui')) ? monorepoRoot : flatRoot;

// ─── Process-level crash protection ─────────────────────────
// Log but do NOT crash the process for unhandled errors.
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]', err);
  setTimeout(() => process.exit(1), 1000);
});

process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED REJECTION]', reason);
  setTimeout(() => process.exit(1), 1000);
});

async function main(): Promise<void> {
  // 1. Load config
  const config = loadConfig();

  // 1b. Enable PII redaction if configured
  if ((config.agent as any)?.piiRedaction) {
    const { enablePiiRedaction } = await import('@agw/security');
    enablePiiRedaction(true);
  }

  // 2. Initialize database
  const home = process.env.HOME || process.env.USERPROFILE;
  if (!process.env.AGW_STATE_DIR && !home) {
    console.error('ERROR: Set AGW_STATE_DIR or HOME environment variable');
    process.exit(1);
  }
  const stateDir = process.env.AGW_STATE_DIR || path.join(home!, '.agw');

  // Database config: AGW_DATABASE_URL(_FILE) → config.databaseUrl → default SQLite
  const dbUrl = databaseUrlFromEnv() || (config as unknown as Record<string, unknown>).databaseUrl as string | undefined;
  const dbDialect = dbUrl ? 'postgres' as const : 'sqlite' as const;
  const db = dbUrl
    ? createDatabase({ type: 'postgres', url: dbUrl })
    : createDatabase(path.join(stateDir, 'gateway.db'));

  if (dbDialect === 'postgres') {
    _bootLog.info('Database: PostgreSQL');
    // Validate PG connection before proceeding
    try {
      await db.get('SELECT 1 as ok');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('\n' + '='.repeat(60));
      console.error('  POSTGRESQL CONNECTION FAILED');
      console.error(`  ${msg}`);
      console.error('');
      console.error('  Check AGW_DATABASE_URL (or AGW_DATABASE_URL_FILE):');
      console.error(`  ${dbUrl?.replace(/:[^:@]+@/, ':***@')}`);
      console.error('');
      console.error('  Ensure PostgreSQL is running and accessible.');
      console.error('='.repeat(60) + '\n');
      process.exit(1);
    }
  }

  // Store stateDir in config for route access
  config._stateDir = stateDir;

  // 3. Run migrations
  const migrationsDir = path.join(__dirname, 'db', 'migrations');
  await runMigrations(db, migrationsDir, dbDialect);

  // 3b. Auto-migrate SQLite → PostgreSQL (if conditions met)
  // Must run BEFORE seed so migrated tenants/users prevent seed from creating new ones
  if (dbDialect === 'postgres') {
    const { autoMigrateSqliteToPg } = await import('./db/migrate-to-pg.js');
    const migResult = await autoMigrateSqliteToPg(db, stateDir);
    if (migResult.migrated) {
      _bootLog.info({ totalRows: migResult.totalRows }, 'Migrated SQLite → PostgreSQL');
    }
  }

  // 3c. Clean up orphaned internal sessions (sub-agents that didn't clean up)
  try {
    const sessionRepo = new SessionRepository(db);
    const cleaned = await sessionRepo.cleanupOrphans();
    if (cleaned > 0) {
      _bootLog.info({ cleaned }, 'Cleaned orphaned internal sessions');
    }
  } catch { /* non-critical */ }

  // 4. Seed database (first run — skipped if migration populated tenants).
  // The first admin is created by redeeming the setup token issued at step 18.
  const seed = await seedDatabase(db);
  if (seed.legacyAdminKey) {
    _bootLog.warn(
      'First run: admin created from AGW_ADMIN_KEY. This variable is deprecated; '
      + 'save the key, then remove AGW_ADMIN_KEY / AGW_ADMIN_KEY_FILE. '
      + 'Leave it unset on new installs to use the one-time setup token.',
    );
  }

  // 4b. Seed default workspace persona files from workspace-defaults/
  {
    const fs = await import('node:fs');
    let workspace = config.agent?.workspace || 'workspace';
    // Resolve relative workspace paths against stateDir (not CWD)
    if (!path.isAbsolute(workspace)) {
      workspace = path.join(stateDir, workspace);
    }
    config.agent.workspace = workspace;
    try {
      fs.mkdirSync(workspace, { recursive: true });
    } catch {
      workspace = path.join(stateDir, 'workspace');
      config.agent.workspace = workspace;
    }
    fs.mkdirSync(workspace, { recursive: true });

    // Copy from workspace-defaults/ (single source of truth)
    const defaultsDir = path.join(projectRoot, 'workspace-defaults');
    if (fs.existsSync(defaultsDir)) {
      for (const file of fs.readdirSync(defaultsDir)) {
        const dest = path.join(workspace, file);
        if (!fs.existsSync(dest)) {
          fs.copyFileSync(path.join(defaultsDir, file), dest);
        }
      }
    }
  }

  // 5. Migrate v1 data if present (SQLite only — PG deployments are fresh)
  const defaultTenant = await db.get<{ id: string }>(
    'SELECT id FROM tenants WHERE slug = ?',
    ['default'],
  );
  const tenantId = defaultTenant?.id || 'default';
  if (defaultTenant && dbDialect === 'sqlite') {
    const migration = await migrateV1Data(db, stateDir, tenantId);
    if (migration.sessions > 0 || migration.messages > 0) {
      _bootLog.info(
        { sessions: migration.sessions, messages: migration.messages, mcpServers: migration.mcpServers },
        'v1 data migration complete',
      );
    }
  }

  // 6. Migrate secrets + create unified secrets store
  migrateToSecretsStore(stateDir);
  const masterKey = resolveMasterKey(stateDir);
  // Pepper API-key hashing with a master-key-derived secret (HMAC-SHA256).
  // Existing SHA-256 hashes keep working and upgrade lazily on next auth.
  setApiKeyPepper(masterKey ? deriveApiKeyPepper(masterKey) : null);
  const secretsStore = new SecretsStore(stateDir, masterKey);
  // Signer for time-limited media URLs (key derived from the master key, so it
  // survives restarts). Without a master key, media falls back to auth-only.
  const mediaSigner = masterKey
    ? createMediaUrlSigner(deriveMediaSigningKey(masterKey))
    : undefined;
  if (secretsStore.isEncrypted) {
    _bootLog.info('Secrets: encrypted (AES-256-GCM envelope encryption)');
  }

  // 6a. Credentials come only from the secrets store. Drop the old credential
  // env vars so the provider SDKs and child processes never pick them up.
  const ignoredCredentialEnv = clearCredentialEnv();
  if (ignoredCredentialEnv.length > 0) {
    _bootLog.warn(
      { ignored: ignoredCredentialEnv },
      'Ignoring credential environment variables; enter these keys on the admin pages instead',
    );
  }

  // 6c. Migrate OAuth token from old namespace to kairo premium namespace
  const oldAuthToken = secretsStore.get('providers.anthropic', 'authToken');
  if (oldAuthToken && !secretsStore.get('kairo.providers.anthropic', 'authToken')) {
    secretsStore.set('kairo.providers.anthropic', 'authToken', oldAuthToken);
    secretsStore.set('providers.anthropic', 'authToken', '');
    _bootLog.info('Moved OAuth token to kairo.providers.anthropic namespace');
  }

  // 6d. Initialize provider registry with secrets store
  const providerRegistry = new ProviderRegistry(config);
  // Replies running now, per conversation, shared by every channel so a typed
  // /stop reaches them without queueing behind them.
  const activeTurns = new ActiveTurns();
  providerRegistry.setSecretsStore(secretsStore);

  // 6e. Auto-fetch model capabilities from provider APIs (background, non-blocking)
  import('./models/refresh.js').then(({ refreshModelCapabilities }) =>
    refreshModelCapabilities(config, secretsStore).catch(() => { /* non-critical */ })
  );

  // 6f. Initialize audit service
  const auditService = new AuditService(db);

  // 7. Initialize tool registry with built-in tools (config-aware filtering)
  const toolRegistry = new ToolRegistry();
  toolRegistry.setPermissionCheckerFromDb(db);
  toolRegistry.setAuditService(auditService);
  // Phase 12: load PreToolUse / PostToolUse / SessionStart / PostCompact
  // hooks from config. setHooks() can be called again on config reload
  // for hot-reload support; for now it's a startup-only application.
  toolRegistry.setHooks((config as { hooks?: unknown }).hooks as Parameters<typeof toolRegistry.setHooks>[0]);
  const toolTimeoutSec = (config.agent as any)?.toolTimeout ?? 120;
  if (toolTimeoutSec > 0) toolRegistry.setDefaultTimeout(toolTimeoutSec * 1000);
  const hasPdftotext = await hasBinary('pdftotext');
  const hasChromium = await hasBinary('chromium') || await hasBinary('chromium-browser');
  if (!hasPdftotext) _bootLog.warn('pdftotext not found — read_pdf tool disabled');
  if (!hasChromium) _bootLog.warn('chromium not found — browse tool disabled');

  const sandboxEnabled = !!config.tools?.sandbox?.enabled;
  const toolEnabledMap: Record<string, boolean> = {
    exec: config.tools?.exec?.enabled !== false,
    web_search: config.tools?.webSearch?.enabled !== false,
    web_fetch: config.tools?.webFetch?.enabled !== false,
    send_email: !!config.tools?.email?.enabled,
    browse: (config.tools?.browse?.enabled !== false) && hasChromium,
    read_pdf: hasPdftotext,
    sandbox_exec: sandboxEnabled,
    sandbox_read_file: sandboxEnabled,
    sandbox_write_file: sandboxEnabled,
    sandbox_list_files: sandboxEnabled,
    desktop_navigate: sandboxEnabled,
    desktop_screenshot: sandboxEnabled,
    desktop_read_page: sandboxEnabled,
    desktop_click_xy: sandboxEnabled,
    desktop_type_raw: sandboxEnabled,
    desktop_key: sandboxEnabled,
    desktop_scroll: sandboxEnabled,
    [IMAGE_GEN_TOOL_NAME]: !!config.model?.image,
  };
  for (const tool of builtinTools) {
    const name = tool.definition.name;
    if (name in toolEnabledMap && !toolEnabledMap[name]) continue;
    toolRegistry.register(tool, { builtin: true });
  }

  // 7a. Initialize media store + load plugins from plugins.json
  const mediaStore = new MediaStore(stateDir, mediaSigner);
  mediaStore.startCleanup();

  // Load plugins.json into runtime config
  config.plugins = loadPlugins(stateDir);

  const pluginLogger = createModuleLogger('plugins');
  const pluginTools = await registerAllPlugins(config, toolRegistry, secretsStore, pluginLogger, mediaStore);
  if (pluginTools.length > 0) {
    _bootLog.info({ count: pluginTools.length }, 'Plugins registered');
  }

  // Phase 6.5: process-wide progress bus for live SSE streaming.
  // Tools publish tool.start / tool.progress / tool.complete / tool.error
  // events here; the SSE endpoint at GET /api/v1/sessions/:id/progress
  // subscribes per-session and streams to the admin UI.
  const progressBus = new ProgressBus();

  // Phase 10 — wire the in-memory background task registry to its
  // durable SQLite table. Surviving `running` rows from the previous
  // process are marked `orphaned` so they stay visible in the admin
  // UI without trying to resume their (now-dead) promises. Tasks
  // older than 7 days are auto-purged on startup.
  await backgroundTaskRegistry.attachDb(db);
  await backgroundTaskRegistry.purgeOlderThan(7);

  // 7b. Migrate old channel-based scopes to user UUID scopes (one-time)
  try {
    const scopeResult = await migrateScopesToUserUUID(config.agent.workspace, db, tenantId);
    if (scopeResult.migrated > 0) {
      _bootLog.info({ migrated: scopeResult.migrated }, 'Migrated scope dirs from channel:sender to user UUID');
    }
  } catch (e) {
    _bootLog.error({ err: e instanceof Error ? e.message : String(e) }, 'Scope migration failed');
  }

  // 7b2. Migrate old documents/ and media/ to shared/ (one-time)
  try {
    const sharedResult = migrateToSharedDir(config.agent.workspace);
    if (sharedResult.migrated) {
      _bootLog.info('Migrated documents/ and media/ to shared/');
    }
  } catch (e) {
    _bootLog.error({ err: e instanceof Error ? e.message : String(e) }, 'Shared dir migration failed');
  }

  // 7c. Initialize memory system
  const memorySystem = new MemorySystem(db, config.agent.workspace, config);
  await memorySystem.init();
  setMemorySystem(memorySystem);

  // 7d. Initialize sandbox container manager (if enabled + Docker available)
  let sandboxManager: ContainerManager | null = null;
  const sandboxConfig = config.tools?.sandbox;
  if (sandboxConfig?.enabled) {
    const dockerOk = await isDockerAvailable(sandboxConfig.dockerSocket);
    if (dockerOk) {
      const imgOk = await imageExists(sandboxConfig.dockerSocket, sandboxConfig.image);
      if (imgOk) {
        const sandboxLog = toAgwLogger(createModuleLogger('sandbox'));
        sandboxManager = new ContainerManager(sandboxConfig, sandboxLog);
        setSandboxManager(sandboxManager);
        setDesktopManager(sandboxManager);
        _bootLog.info({ image: sandboxConfig.image }, 'Sandbox: enabled');
      } else {
        console.warn(`  Sandbox: image '${sandboxConfig.image}' not found — sandbox_exec disabled`);
      }
    } else {
      console.warn(`  Sandbox: Docker not reachable at ${sandboxConfig.dockerSocket} — sandbox_exec disabled`);
    }
  }

  // 8. Create Fastify server (needed before MCP bridge for server.log)
  const server = await createServer({ db, config });

  // 9. One-time DB→config migration for MCP servers (SQLite only), then initialize bridge
  const mcpMigrated = dbDialect === 'sqlite' ? await migrateDbMcpToConfig(db, CONFIG_PATH) : 0;
  if (mcpMigrated > 0) {
    _bootLog.info({ count: mcpMigrated }, 'DB→config migration: MCP servers moved to config.json');
    // Reload config to pick up migrated MCP servers
    const refreshed = loadConfig();
    config.mcp = refreshed.mcp;
  }

  const mcpBridge = new MCPBridge(config, CONFIG_PATH, (server.log as unknown as Logger).child({ category: 'mcp' }));
  mcpBridge.setToolRegistry(toolRegistry);
  mcpBridge.setSecretsStore(secretsStore);
  await mcpBridge.init();

  // 10. Create the agent runner factory — resolves sessions and builds AgentContext
  const sessionRepo = new SessionRepository(db);

  // Shared services — populated later, referenced by closures
  const sharedServices: {
    cronScheduler?: any;
    telegramSend?: (text: string, chatId?: string) => Promise<void>;
    whatsappSend?: (text: string, jid?: string) => Promise<void>;
    browserManager?: any;
  } = {};

  // Browser session manager — lazy-initialized on first browse tool call
  try {
    const { BrowserSessionManager } = await import('./browser/session-manager.js');
    sharedServices.browserManager = new BrowserSessionManager();
  } catch {
    // Chromium may not be installed — browse tool will return an error
  }

  // Every LLM call is recorded once, by the caller built for its context.
  const usageRecording: RecordingDependencies = {
    call: (args) => providerRegistry.callWithFailover(args),
    usage: new UsageRepository(db),
    config,
  };

  /** Workspace spending limits, plus the account's personal limits when there is one. */
  const checkAccountBudget = async (userId: string | undefined) => {
    const row = userId
      ? await db.get<{ settings: string }>('SELECT settings FROM users WHERE id = ?', [userId])
      : undefined;
    let settings: Record<string, unknown> | undefined;
    try {
      settings = row?.settings ? JSON.parse(row.settings) as Record<string, unknown> : undefined;
    } catch {
      _agentLog.warn({ userId }, 'Ignoring unreadable user settings for the budget check');
    }
    return checkBudget(db, config, tenantId, userId, settings);
  };

  const createRunner: AgentRunner = async (
    inbound: InboundMessage,
    callbacks?: AgentCallbacks,
  ): Promise<AgentResult> => {
    // Model checks below (shown web model, session choice, routing) read
    // providers synchronously; wait for a complete list (first use, or a
    // reinit after a settings change).
    await providerRegistry.ready();
    // Stopped while it waited: nothing is created, stored or spent.
    if (callbacks?.signal?.aborted) return { text: null, aborted: true };

    // Resolve or create a session for this chat
    const chatIdStr = String(inbound.chatId);

    // Resolve the active account within this tenant: trusted account ids for
    // web/API/scheduled turns, sender links only for messaging channels.
    const resolvedUser = await resolveTurnAccount(db, tenantId, inbound);
    // Group sessions must never be owned by a single user — multiple people share them.
    // resolvedUser is still used for per-request permission checking (AgentContext.user).
    const isGroupChat = isGroupChatId(chatIdStr);
    const validUserId = isGroupChat ? undefined : resolvedUser?.id;
    // Spend is billed to the real account behind the message, including the
    // sender in a group chat, so personal limits cannot be bypassed in groups.
    // System jobs and unlinked senders bill to the workspace only.
    const billingUserId = resolvedUser?.id;

    // API turns always belong to an account; one that is gone (deactivated, or
    // moved while the request waited) must not fall through to an anonymous turn.
    if (inbound.channel === 'api' && !resolvedUser) {
      _agentLog.warn({ category: 'security' }, 'Refusing an API turn whose account is no longer active');
      return { text: API_ACCOUNT_UNAVAILABLE_TEXT, error: true };
    }

    // A model choice the sender may not make is refused before a session is
    // created or an expired one's memory extraction starts (runAgent checks
    // again for other callers).
    const choicePrincipal = resolvePrincipal(inbound.channel, inbound.userId ? String(inbound.userId) : undefined, resolvedUser);
    const choiceRefusal = explicitModelChoiceRefusal(config, { userId: validUserId, user: choicePrincipal ?? undefined }, inbound);
    if (choiceRefusal) {
      _agentLog.info({ channel: inbound.channel, category: 'routing' }, 'Model choice not allowed for this sender; turn refused');
      return { text: choiceRefusal, error: true };
    }

    // Derive scope key for memory isolation:
    // - Group chats → group scope (shared group memory)
    // - Individual chats → user scope (personal memory by UUID)
    // Inbound channel files are saved with the same rule (agent/conversation-scope.ts).
    // A file saved for a different scope (the sender's link changed while the
    // message waited) must not reach this turn: nothing is stored or sent on.
    const { scopeKey, refusal } = gateTurnScope(inbound, resolvedUser?.id);
    if (refusal) {
      _agentLog.warn({ channel: inbound.channel, category: 'security' }, 'Refusing a turn whose attachment was saved for another scope');
      return refusal;
    }

    // Keyed lookup (indexed) — resolves the chat's session regardless of how
    // many sessions exist. The previous linear scan was capped at 500 and
    // silently forked a new session (losing history) past the cap (#186).
    let sessionRow = await sessionRepo.findByChat(tenantId, inbound.channel, chatIdStr);

    // Session lifecycle: check if the existing session should be expired.
    // Cron/internal channels always get a fresh session (#269).
    // Interactive channels check resetHour and idleMinutes (#268).
    const isCronChannel = inbound.channel === 'cron' || inbound.channel === 'internal';
    let rollover: SessionRollover | null = null;
    if (sessionRow && (isCronChannel || isSessionExpired(sessionRow, config.session, config.agent?.timezone))) {
      const reason = isCronChannel ? 'cron-fresh' : 'expired';
      _agentLog.info(
        { oldSessionId: sessionRow.id, reason, channel: inbound.channel },
        'Previous session expired — starting fresh',
      );
      // Extraction uses the expired session's own scope, never the incoming sender's (#347).
      rollover = sessionRollover(sessionRow, { tenantId, channel: inbound.channel, chatId: chatIdStr });
      sessionRow = undefined;
    }

    // Web turns run only on the model the sender's picker showed (changed in
    // another tab, or lost with an expired session, means refuse before spending).
    const expectation = checkExpectedModel(
      inbound.expectedModel, sessionRow ?? null,
      { id: validUserId, mayChoose: roleMayChooseModel(config, resolvedUser?.role) },
      config, (prefix) => providerRegistry.hasProviderSync(prefix),
    );
    if (!expectation.ok) {
      _agentLog.info({ channel: inbound.channel, category: 'routing' }, 'Refusing a turn whose shown model no longer matches the chat');
      return { text: WEBCHAT_MODEL_CHANGED_MESSAGE, error: true, modelMismatch: true };
    }

    // Stopped while the session was looked up: create nothing. Past this point
    // a replaced session's memory extraction still runs, as no later message
    // would trigger it again.
    if (callbacks?.signal?.aborted) return { text: null, aborted: true };

    if (!sessionRow) {
      const sessionId = crypto.randomUUID();
      sessionRow = await sessionRepo.create({
        id: sessionId,
        tenantId,
        userId: validUserId,
        channel: inbound.channel,
        chatId: chatIdStr,
        // Records its scope, and after automatic expiry which session it continues (#347).
        metadata: withModelChoice(sessionCreationMetadata(rollover?.expiredSessionId ?? null, inbound.channel, scopeKey), expectation.store),
      });
      // Audit: session.create
      try {
        await auditService.log({
          tenantId,
          userId: validUserId,
          action: 'session.create',
          resource: sessionId,
          details: { channel: inbound.channel, chatId: chatIdStr },
        });
      } catch { /* audit should not break session creation */ }
    }

    if (scopeKey) {
      try {
        ensureScopeDir(config.agent.workspace, scopeKey, {
          name: inbound.senderName,
          channel: inbound.channel,
          userId: inbound.userId,
        });
      } catch (e) {
        // Fail closed: a scope folder that is a symlink (or not a folder) must not be written through.
        _agentLog.error({ scopeKey, err: e instanceof Error ? e.message : String(e), category: 'security' }, 'Refusing to use an unsafe scope folder');
        throw e;
      }
    }

    // ── Phase 6 per-turn services ──────────────────────────
    // One instance per createRunner invocation (= one inbound message =
    // one user turn). Lifetime: until this function's returned Promise
    // settles. Threaded into tool context via enrichedCtx below.
    const fileState = new FileStateTracker();
    const resultBudget = new ResultBudget();
    const loopDetector = new LoopDetector();
    const resultStorage = new ResultStorage({
      workspaceDir: config.agent.workspace,
      scopeKey,
      sessionId: sessionRow.id,
    });

    // ── Phase 8: deferred tool loading ─────────────────────
    // When enabled (default), the initial prompt only shows tools
    // marked `alwaysLoad: true`. Everything else is discoverable via
    // `tool_search`, which loads tools into this session's loaded
    // set. The agent loop's `refreshTools` callback picks up
    // newly-loaded tools between rounds. Set `agent.deferToolLoading
    // = false` in config or `AGW_DEFER_TOOLS=false` in env to
    // disable and send every tool on every turn (pre-Phase-8 shape).
    const deferEnvDisabled = process.env.AGW_DEFER_TOOLS === 'false';
    const deferToolLoading =
      !deferEnvDisabled &&
      ((config.agent as unknown as { deferToolLoading?: boolean })?.deferToolLoading !== false);

    // Resolve the security principal for this turn (role + elevation). This is
    // the single source of truth for both tool-loading and tool-execution.
    //
    // SECURITY (#179): a user-owned cron is dispatched on the 'internal'
    // channel carrying its owner's id. If that owner is no longer an active
    // account, resolvePrincipal returns null and we REFUSE the turn — never
    // falling through to a system-admin principal, which would let a
    // deactivated user's stored prompt run with full elevated privileges.
    const claimedUserId = inbound.userId ? String(inbound.userId) : undefined;
    const principal = resolvePrincipal(inbound.channel, claimedUserId, resolvedUser);
    if (!principal) {
      // Record the denied privileged turn in the tamper-evident audit trail —
      // this refusal is exactly the event a security audit needs to see.
      try {
        await auditService.log({
          tenantId,
          userId: claimedUserId,
          action: 'turn.refused',
          resource: chatIdStr,
          details: { channel: inbound.channel, reason: 'claimed user is not an active account' },
        });
      } catch { /* audit failure must not mask the refusal */ }
      throw new Error(
        `Refusing turn on channel "${inbound.channel}": claimed user "${claimedUserId}" is not an active account`,
      );
    }

    const toolOpts = {
      userRole: principal.role,
      db,
      tenantId,
      elevated: principal.elevated,
    };

    const initialTools = deferToolLoading
      ? await toolRegistry.getAlwaysLoadDefinitions(toolOpts)
      : await toolRegistry.getDefinitions(toolOpts);

    const refreshTools = deferToolLoading
      ? () => toolRegistry.getDefinitionsForSession(sessionRow.id, toolOpts)
      : undefined;

    const sessionId = sessionRow.id;

    // ── Budget check ──────────────────────────────────────
    // Runs when a workspace cap is set or the message comes from a known account
    // (who may have a personal cap). checkBudget returns at once when no cap applies.
    const budgetCfg = (config.agent as { budget?: { dailyCapUsd?: number; monthlyCapUsd?: number } } | undefined)?.budget;
    const tenantCapSet = (budgetCfg?.dailyCapUsd ?? 0) > 0 || (budgetCfg?.monthlyCapUsd ?? 0) > 0;
    if (tenantCapSet || billingUserId) {
      const budgetResult = await checkAccountBudget(billingUserId);
      if (!budgetResult.allowed) {
        if (rollover) {
          _agentLog.info({ sessionId: rollover.expiredSessionId }, 'Session-end memory extraction skipped: spending limit reached');
        }
        return { text: budgetResult.reason ?? 'The spending limit has been reached.', error: true };
      }
    }

    // Session-end memory extraction: flush the outgoing session's knowledge
    // to disk before it's forgotten. Runs async (non-blocking) — the new
    // session starts immediately. By the user's 2nd message, extraction
    // will have completed and files are available for prompt injection.
    // Runs after the budget check so an exhausted limit stops it too, and
    // bills the expired session's owner (group sessions have none), whose own
    // limits apply when they are not the current sender.
    const extractionOwnerAllowed = !rollover?.userId || rollover.userId === billingUserId
      || (await checkAccountBudget(rollover.userId)).allowed;
    if (rollover && !extractionOwnerAllowed) {
      _agentLog.info({ sessionId: rollover.expiredSessionId }, 'Session-end memory extraction skipped: spending limit reached');
    }
    if (rollover && rollover.turns > 0 && !rollover.extractionScope) {
      _agentLog.info({ sessionId: rollover.expiredSessionId }, 'Session-end memory extraction skipped: owner of the expired session is unknown');
    }
    if (rollover && rollover.turns > 0 && rollover.extractionScope && extractionOwnerAllowed) {
      triggerSessionEndExtraction({
        sessionId: rollover.expiredSessionId,
        channel: inbound.channel,
        scopeKey: rollover.extractionScope,
        db,
        config,
        callLLM: createRecordingCaller(usageRecording, {
          tenantId, billingUserId: rollover.userId, sessionId: rollover.expiredSessionId, defaultPurpose: 'memory',
        }),
      });
    }

    // Sub-agents (including background ones) bill like the turn that started
    // them and are attributed to its session; their own sessions are virtual.
    const turnUsage = { tenantId, billingUserId, sessionId };
    const turnCallLLM = createRecordingCaller(usageRecording, { ...turnUsage, defaultPurpose: 'chat' });
    const subagentCallLLM = createRecordingCaller(usageRecording, { ...turnUsage, defaultPurpose: 'subagent' });


    try {
    const result = await runAgent(inbound, callbacks || {}, {
      db,
      config,
      session: sessionRow,
      tenantId,
      userId: validUserId,
      // User context for tool permissions + scope isolation. Resolved above by
      // resolvePrincipal (#179):
      // - Resolved user → their actual role from DB
      // - System channel with no specific user → system admin
      // - Unlinked real channel sender → restricted anonymous user
      // - System channel with an unresolved specific owner → refused above
      user: principal,
      scopeKey,
      // Cancellation: a channel (e.g. webchat chat.stop) passes an AbortSignal
      // via callbacks; thread it so kill/stop actually halts the loop (#181).
      signal: callbacks?.signal,
      closeCancellation: callbacks?.closeCancellation,
      callLLM: turnCallLLM,
      isProviderAvailable: (prefix) => providerRegistry.hasProviderSync(prefix),
      tools: initialTools,
      refreshTools,
      executeTool: async (name, args, ctx) => {
        // Inject shared services + sub-agent context into tool executor
        const enrichedCtx = {
          ...ctx,
          db,
          config,
          tenantId,
          callLLM: subagentCallLLM,
          tools: await toolRegistry.getDefinitions({
            userRole: (ctx as Record<string, any>).user?.role || 'user',
            db,
            tenantId,
            elevated: !!(ctx as Record<string, any>).user?.elevated,
          }),
          executeTool: (toolName: string, toolArgs: Record<string, unknown>, toolCtx: any) => {
            return toolRegistry.execute(toolName, toolArgs, { ...toolCtx, ...enrichedCtx } as any);
          },
          // Phase 8: tool_search needs direct registry access to query
          // the full tool surface (including deferred tools) and mutate
          // the session's loaded set via loadForSession().
          toolRegistry,
          subagentDepth: 0,
          scopeKey,
          secretsStore,
          // Phase 6 per-turn services (see FileStateTracker / ResultBudget /
          // LoopDetector / ResultStorage). Passed through so the registry's
          // execute() can read them for loop detection + byte accounting;
          // individual tools opt in via context.fileState / context.resultBudget.
          fileState,
          resultBudget,
          loopDetector,
          resultStorage,
          // Phase 6.5: live progress bus (process-wide singleton). The
          // registry wraps context.progress per-call so tool authors can
          // emit custom in-flight events without knowing their own callId,
          // and publishes tool.start / tool.complete automatically.
          progressBus,
          // Phase 10: process-lifetime background task registry. Tools
          // read via ctx.backgroundTasks; the spawn_agent / task_*
          // builtins fall back to the exported singleton when it's
          // missing, but threading it through keeps tests swappable.
          backgroundTasks: backgroundTaskRegistry,
          cronScheduler: sharedServices.cronScheduler,
          browserManager: sharedServices.browserManager,
          telegramSend: sharedServices.telegramSend,
          whatsappSend: sharedServices.whatsappSend,
          broadcastToWeb,
          broadcastToUser,
          broadcastToAdmins,
          checkOutboundAllowed: (channel: 'whatsapp' | 'telegram', recipient: string) =>
            checkOutboundAllowed(channel, recipient, config, db),  // already returns Promise
          braveApiKey: secretsStore.get('tools.webSearch', 'apiKey') || config.tools?.webSearch?.apiKey || '',
          pluginReloader: () => reloadPlugins(config, toolRegistry, secretsStore, pluginLogger, mediaStore),
          mediaStore,
        };
        return toolRegistry.execute(name, args, enrichedCtx as any);
      },
      isToolConcurrencySafe: (name) => toolRegistry.isConcurrencySafe(name),
    });
    return { ...result, sessionId };
    } finally {
      toolRegistry.cleanupSession(sessionId);
    }
  };

  // 11. Register auth plugin (BEFORE routes)
  await server.register(authPlugin, { db, auditService, mediaSigner });

  // 12. Register ALL routes
  await server.register(registerHealthRoutes, { secretsStore });
  await server.register(registerAuthRoutes);
  await server.register(registerSetupRoutes, { tenantId, auditService });
  await server.register(registerSessionRoutes, { progressBus });
  // Config change handler — hot-reload channels when toggled via Settings UI
  const onConfigChange = async (dotPath: string, value: unknown) => {
    // A short follow-up ("yes") must not inherit a tier someone may no longer choose.
    if (dotPath === MODEL_CHOICE_CONFIG_PATH || dotPath === '*') routingTierMemory.clearAll();
    if (dotPath === 'channels.whatsapp.enabled') {
      if (value && !channelRegistry.whatsapp) {
        const waChannel = createWhatsAppChannel(config, db, tenantId, activeTurns);
        await waChannel.start(createRunner);
        waChannel.setAlertEmitter(emitFailure);
        channelRegistry.whatsapp = waChannel;
        server.log.info('WhatsApp channel started via Settings');
      } else if (!value && channelRegistry.whatsapp) {
        await channelRegistry.whatsapp.stop();
        channelRegistry.whatsapp = undefined;
        alertManager.emitSuccess('channel.disconnected', { source: 'whatsapp', channel: 'whatsapp' });
        server.log.info('WhatsApp channel stopped via Settings');
      }
    }
    // Kairo Premium config hot-reload (enabled, mode, defaultModel)
    if (dotPath.startsWith('providers.kairoPremium.')) {
      await providerRegistry.reinitProviders();
      // Refresh model capabilities (new provider config may access different models)
      import('./models/refresh.js').then(({ refreshModelCapabilities }) =>
        refreshModelCapabilities(config, secretsStore).catch(() => { /* non-critical */ })
      );
      server.log.info({ dotPath, value }, 'Kairo Premium config changed via Settings');
    }
    // Tool toggle hot-reload
    if (dotPath.startsWith('tools.') && dotPath.endsWith('.enabled')) {
      const toolKeyMap: Record<string, string> = {
        'tools.exec.enabled': 'exec',
        'tools.webSearch.enabled': 'web_search',
        'tools.webFetch.enabled': 'web_fetch',
        'tools.email.enabled': 'send_email',
      };
      const toolName = toolKeyMap[dotPath];
      if (toolName) {
        if (value) {
          const tool = builtinTools.find(t => t.definition.name === toolName);
          if (tool && !toolRegistry.has(toolName)) {
            toolRegistry.register(tool, { builtin: true });
            server.log.info(`Tool ${toolName} enabled via Settings`);
          }
        } else {
          if (toolRegistry.has(toolName)) {
            toolRegistry.unregister(toolName);
            server.log.info(`Tool ${toolName} disabled via Settings`);
          }
        }
      }
    }
    // Image model hot-reload: the image tool exists only while an image model is chosen
    if (dotPath === 'model.image' || dotPath === '*') {
      const enabled = !!config.model?.image;
      const tool = builtinTools.find(t => t.definition.name === IMAGE_GEN_TOOL_NAME);
      if (enabled && tool && !toolRegistry.has(IMAGE_GEN_TOOL_NAME)) {
        toolRegistry.register(tool, { builtin: true });
        server.log.info('Image generation tool enabled via Settings');
      } else if (!enabled && toolRegistry.has(IMAGE_GEN_TOOL_NAME)) {
        toolRegistry.unregister(IMAGE_GEN_TOOL_NAME);
        server.log.info('Image generation tool disabled via Settings');
      }
    }
    // Sandbox hot-reload
    if (dotPath === 'tools.sandbox.enabled') {
      if (value && !sandboxManager) {
        const sbConfig = config.tools?.sandbox;
        if (sbConfig) {
          const dockerOk = await isDockerAvailable(sbConfig.dockerSocket);
          if (dockerOk) {
            const imgOk = await imageExists(sbConfig.dockerSocket, sbConfig.image);
            if (imgOk) {
              const sbLog = toAgwLogger(createModuleLogger('sandbox'));
              sandboxManager = new ContainerManager(sbConfig, sbLog);
              setSandboxManager(sandboxManager);
              setDesktopManager(sandboxManager);
              // Register sandbox + desktop tools
              const sandboxToolNames = ['sandbox_exec', 'sandbox_read_file', 'sandbox_write_file', 'sandbox_list_files'];
              const desktopToolNames = ['desktop_navigate', 'desktop_screenshot', 'desktop_read_page', 'desktop_click_xy', 'desktop_type_raw', 'desktop_key', 'desktop_scroll'];
              const allToolNames = [...sandboxToolNames, ...desktopToolNames];
              for (const tool of builtinTools) {
                if (allToolNames.includes(tool.definition.name) && !toolRegistry.has(tool.definition.name)) {
                  toolRegistry.register(tool, { builtin: true });
                }
              }
              server.log.info('Sandbox enabled via Settings');
            } else {
              server.log.warn(`Sandbox image '${sbConfig.image}' not found`);
            }
          } else {
            server.log.warn('Docker not reachable — sandbox not started');
          }
        }
      } else if (!value && sandboxManager) {
        await sandboxManager.destroyAll();
        setSandboxManager(null);
        setDesktopManager(null);
        sandboxManager = null;
        // Unregister sandbox + desktop tools
        const toolsToRemove = [
          'sandbox_exec', 'sandbox_read_file', 'sandbox_write_file', 'sandbox_list_files',
          'desktop_navigate', 'desktop_screenshot', 'desktop_read_page', 'desktop_click_xy',
          'desktop_type_raw', 'desktop_key', 'desktop_scroll',
        ];
        for (const name of toolsToRemove) {
          if (toolRegistry.has(name)) toolRegistry.unregister(name);
        }
        server.log.info('Sandbox disabled via Settings');
      }
    } else if (dotPath.startsWith('tools.sandbox.') && sandboxManager) {
      const sbConfig = config.tools?.sandbox;
      if (sbConfig) sandboxManager.updateConfig(sbConfig);
    }
    // Plugin hot-reload
    if (dotPath.startsWith('plugins.') || dotPath === 'plugins') {
      try {
        const reloaded = await reloadPlugins(config, toolRegistry, secretsStore, pluginLogger, mediaStore);
        server.log.info({ count: reloaded.length }, 'Plugins reloaded via Settings');
      } catch (e) {
        server.log.error(e, 'Failed to reload plugins');
      }
    }
    if (dotPath === 'channels.telegram.enabled') {
      const tgToken = secretsStore.get('channels.telegram', 'botToken') || config.channels.telegram.botToken;
      if (value && !channelRegistry.telegram && tgToken) {
        const tgChannel = createTelegramChannel(config, db, tenantId, secretsStore, activeTurns);
        await tgChannel.start(createRunner);
        channelRegistry.telegram = tgChannel;
        tgAlertChannel.setSender((chatId, text) => channelRegistry.telegram!.sendToChat(text, chatId));
        server.log.info('Telegram channel started via Settings');
      } else if (!value && channelRegistry.telegram) {
        await channelRegistry.telegram.stop();
        channelRegistry.telegram = undefined;
        tgAlertChannel.setSender(null as unknown as (chatId: string, text: string) => Promise<void>);
        server.log.info('Telegram channel stopped via Settings');
      }
    }
    if (dotPath === 'agent.piiRedaction') {
      const { enablePiiRedaction } = await import('@agw/security');
      enablePiiRedaction(!!value);
      server.log.info({ enabled: !!value }, 'PII redaction toggled via Settings');
    }
    if (dotPath === 'agent.toolTimeout') {
      const sec = typeof value === 'number' ? value : 120;
      toolRegistry.setDefaultTimeout(sec * 1000);
      server.log.info({ timeoutSec: sec }, 'Tool timeout updated via Settings');
    }
  };

  // Admin endpoint: list all registered tool definitions (for permission management UI)
  server.get('/api/v1/admin/tool-definitions', { preHandler: [requireRole('admin')] }, async () => {
    const allTools = await toolRegistry.getDefinitions();
    return allTools.map(t => ({ name: t.name, description: t.description }));
  });

  await server.register(registerConfigRoutes, { auditService, onConfigChange });
  await server.register(registerSandboxRoutes, { getContainerManager: () => sandboxManager });
  await server.register(registerDesktopRoutes, { getContainerManager: () => sandboxManager });
  await server.register(registerUsageRoutes, { auditService });
  await server.register(registerUserRoutes);
  await server.register(registerLogRoutes);
  await server.register(registerProgressRoutes, { progressBus });
  await server.register(registerBackgroundTaskRoutes);
  await server.register(registerAuditRoutes);
  await server.register(registerMCPRoutes, { auditService, mcpBridge });
  await server.register(chatRoutes, {
    runner: createRunner,
    tenantId,
    activeTurns,
    isCredentialCurrent: (user) => isCredentialCurrent(db, user),
    isModelAvailable: async (model) => {
      await providerRegistry.ready();
      return isModelUsable(model, config, (prefix) => providerRegistry.hasProviderSync(prefix));
    },
    // The account's current role: it may have changed since the key was checked.
    checkModelChoice: async (user, model) => {
      const row = await db.get<{ role: string }>('SELECT role FROM users WHERE id = ?', [user.id]);
      return modelChoiceRefusal(config, row?.role, model);
    },
  });
  await server.register(registerWorkspaceRoutes);
  await server.register(registerSystemRoutes, { providerRegistry, secretsStore });
  await server.register(registerCompatibleProviderRoutes, { providerRegistry, secretsStore, auditService });
  await server.register(registerImageGenerationRoutes, { secretsStore });
  await server.register(registerDatabaseRoutes);
  await server.register(registerMediaRoutes, { mediaStore });

  // 13. Start cron scheduler
  const scheduler = new CronScheduler({
    stateDir,
    db,
    tenantId,
    logger: (server.log as unknown as Logger).child({ category: 'cron' }),
    executor: async (job) => withTraceIdAsync(async () => {
      // SECURITY (#179): a user-owned cron must run as its owner. If a job
      // carries an owner id that does not resolve to an active account —
      // deactivated/deleted, or a forged 'system'/other id — DISABLE the job
      // and skip. Otherwise createRunner would refuse it turn-after-turn (it
      // never escalates a user-owned 'internal' turn to system admin).
      // Genuine system crons carry no owner (job.userId is null) and are
      // exempt; the `!owner` branch never fires for them.
      if (job.userId) {
        const owner = await db.get<{ id: string }>(
          'SELECT id FROM users WHERE id = ? AND active = 1',
          [job.userId],
        );
        if (!owner) {
          scheduler.update(job.id, { enabled: false });
          server.log.warn(
            { jobId: job.id, userId: job.userId },
            'Cron job owner is not an active user — job disabled',
          );
          return { text: undefined };
        }
      }
      // Use job owner's userId if set — cron runs with their permissions
      const cronUserId = job.userId || 'system';

      // Variety mode: inject theme tracking for creative crons that need diverse output
      const needsVariety = !!job.variety;
      let promptWithContext = job.prompt;

      if (needsVariety) {
        const exclusionList = loadCronOutputHistory(stateDir, job.id);
        const themeInstruction = '\n\nAfter generating your content, call the record_theme tool with a short description (under 10 words) of the theme you chose.';
        promptWithContext = exclusionList
          ? `${job.prompt}\n\nAlready covered: ${exclusionList}\nDo NOT repeat any topic or theme listed above. Choose something distinctly different.${themeInstruction}`
          : `${job.prompt}${themeInstruction}`;
      }

      const inbound: InboundMessage = {
        text: promptWithContext,
        channel: job.userId ? 'internal' : 'cron',
        chatId: `${CRON_CHAT_PREFIX}${job.id}`,
        chatType: 'private',
        userId: cronUserId,
        senderName: 'Cron',
      };

      const result = await createRunner(inbound);

      // Save this run's output for future context injection
      if (result.text) {
        try {
          saveCronOutput(stateDir, job.id, result.text);
        } catch (e) {
          const cronLog = createModuleLogger('cron');
          cronLog.warn({ jobId: job.id, err: e instanceof Error ? e.message : String(e) }, 'Failed to save cron output history');
        }
      }

      return { text: result.text ?? undefined, media: result.media };
    }),
    deliverer: createScheduledDeliverer({
      checkOutbound: (channel, to) => checkOutboundAllowed(channel, to, config, db),
      messaging: (channel) => channelRegistry[channel],
      broadcastToUser,
      broadcastToAdmins,
      warn: (data, msg) => createModuleLogger('cron').warn(data, msg),
    }),
  });
  // Registered once: each call resolves its own job from the run's session,
  // so variety jobs that run at the same time cannot remove or redirect it.
  toolRegistry.register(createRecordThemeTool(stateDir, (jobId) => scheduler.get(jobId)));
  await scheduler.start();
  sharedServices.cronScheduler = scheduler;

  // Migrate: seed outbound allowlists from existing active cron targets
  try {
    migrateOutboundAllowlist(scheduler, config);
  } catch { /* non-critical — existing crons may need manual allowlisting */ }

  // Register cron routes (needs scheduler)
  await server.register(registerCronRoutes, { scheduler });

  // 14. Register @fastify/websocket at server level (shared by webchat + browser bridge)
  await server.register(import('@fastify/websocket'), {
    options: { maxPayload: 1 * 1024 * 1024 },
  });

  // 14a. Register WebSocket (webchat) plugin
  await server.register(webchatPlugin, {
    db, config, runner: createRunner, secretsStore, tenantId, activeTurns,
    isProviderAvailable: (prefix) => providerRegistry.hasProviderSync(prefix),
    providersReady: () => providerRegistry.ready(),
  });

  // 14b. Register browser bridge WebSocket (for Chrome extension remote browsing)
  try {
    const { browserBridgePlugin } = await import('./browser/bridge.js');
    await server.register(browserBridgePlugin, { db, config });
  } catch { /* browser bridge not available — non-critical */ }

  // 15. Channel registry — mutable so channels can be hot-reloaded via Settings
  const channelRegistry: {
    telegram?: TelegramChannelInstance;
    whatsapp?: WhatsAppChannelInstance;
  } = {};

  // Shared services read from registry (lazy lookup) so they always see the current instance
  sharedServices.telegramSend = async (text: string, chatId?: string) => {
    if (!channelRegistry.telegram) throw new Error('Telegram channel not enabled');
    if (chatId) {
      const check = await checkOutboundAllowed('telegram', chatId, config, db);
      if (!check.allowed) throw new Error(`Outbound blocked: ${check.reason}`);
    }
    return channelRegistry.telegram.sendToChat(text, chatId);
  };
  sharedServices.whatsappSend = async (text: string, jid?: string) => {
    if (!channelRegistry.whatsapp) throw new Error('WhatsApp channel not enabled');
    if (jid) {
      const check = await checkOutboundAllowed('whatsapp', jid, config, db);
      if (!check.allowed) throw new Error(`Outbound blocked: ${check.reason}`);
    }
    return channelRegistry.whatsapp.sendToChat(text, jid);
  };

  // Start Telegram (if enabled — check secrets store first, then config)
  const startupTgToken = secretsStore.get('channels.telegram', 'botToken') || config.channels?.telegram?.botToken;
  if (config.channels?.telegram?.enabled && startupTgToken) {
    const tgChannel = createTelegramChannel(config, db, tenantId, secretsStore, activeTurns);
    await tgChannel.start(createRunner);
    channelRegistry.telegram = tgChannel;
  }

  // Start WhatsApp (if enabled)
  if (config.channels?.whatsapp?.enabled) {
    const waChannel = createWhatsAppChannel(config, db, tenantId, activeTurns);
    await waChannel.start(createRunner);
    channelRegistry.whatsapp = waChannel;
  }

  // 15b. Alert system
  const alertsConfig = config.alerts;
  const alertManager = new AlertManager({ config: alertsConfig, db });

  const wsAlertChannel = new WebSocketAlertChannel();
  alertManager.registerChannel(wsAlertChannel);

  const tgAlertChannel = new TelegramAlertChannel();
  if (channelRegistry.telegram) {
    tgAlertChannel.setSender((chatId, text) => channelRegistry.telegram!.sendToChat(text, chatId));
  }
  const tgAdminIds = alertsConfig.delivery?.telegram?.chatIds?.length
    ? alertsConfig.delivery.telegram.chatIds
    : (config.channels?.telegram as any)?.allowFrom ?? [];
  tgAlertChannel.setChatIds(tgAdminIds);
  alertManager.registerChannel(tgAlertChannel);

  const webhookAlertChannel = new WebhookAlertChannel();
  if (alertsConfig.delivery?.webhook?.urls?.length) {
    webhookAlertChannel.setConfig(alertsConfig.delivery.webhook.urls, alertsConfig.delivery.webhook.secret || '');
  }
  alertManager.registerChannel(webhookAlertChannel);

  // Wire alert emitters
  const { filterOutput } = await import('@agw/security');
  const emitFailure: typeof alertManager.emitFailure = (event) => {
    alertManager.emitFailure({ ...event, message: filterOutput(event.message), title: filterOutput(event.title) });
  };
  if (channelRegistry.whatsapp) channelRegistry.whatsapp.setAlertEmitter(emitFailure);
  providerRegistry.setAlertEmitter(emitFailure);
  scheduler.setAlertEmitter(emitFailure);

  // Start channel health probes
  const channelProbe = new ChannelHealthProbe(alertManager, channelRegistry as any);
  if (alertsConfig.enabled) channelProbe.start();

  // Register WhatsApp routes
  await server.register(registerWhatsAppRoutes, { channelRegistry });

  // Register unified channels status route
  await server.register(registerChannelRoutes, { channelRegistry, config, secretsStore });

  // Alert test + status endpoint (admin only)
  server.post('/api/v1/admin/alerts/test', { preHandler: [requireRole('admin')] }, async () => {
    alertManager.emitFailure({
      type: ALERT_TYPES.SYSTEM_TEST,
      severity: 'warning',
      source: 'admin',
      labels: { source: 'admin', trigger: 'manual-test' },
      title: 'Test alert',
      message: 'This is a test alert triggered from the admin panel',
    });
    alertManager.emitFailure({
      type: ALERT_TYPES.SYSTEM_TEST,
      severity: 'warning',
      source: 'admin',
      labels: { source: 'admin', trigger: 'manual-test' },
      title: 'Test alert',
      message: 'This is a test alert triggered from the admin panel',
    });
    return { ok: true, message: 'Test alert fired (2 failures to exceed threshold)' };
  });
  server.get('/api/v1/admin/alerts', { preHandler: [requireRole('admin')] }, async () => {
    return { firing: alertManager.getFiringAlerts(), all: alertManager.getStore().getAll() };
  });

  // 16. Serve static UI files
  // Try SvelteKit build first, fall back to legacy public/index.html
  const svelteKitBuild = path.join(projectRoot, 'packages', 'ui', 'build');
  const legacyPublic = path.join(projectRoot, 'public');
  const fs = await import('node:fs');

  if (fs.existsSync(svelteKitBuild)) {
    await server.register(import('@fastify/static'), {
      root: svelteKitBuild,
      prefix: '/',
      decorateReply: false,
    });

    // SPA fallback: serve index.html for all non-API, non-WS routes
    // This enables direct URL access to client-side routes like /admin/cron
    server.setNotFoundHandler((request, reply) => {
      const url = request.url || '';
      // Don't intercept API routes or WebSocket
      if (url.startsWith('/api/') || url === '/ws') {
        reply.code(404).send({ error: 'Not found', statusCode: 404 });
        return;
      }
      // Serve index.html for SPA client-side routing
      const indexPath = path.join(svelteKitBuild, 'index.html');
      if (fs.existsSync(indexPath)) {
        reply.type('text/html').send(fs.readFileSync(indexPath));
      } else {
        reply.code(404).send({ error: 'Not found', statusCode: 404 });
      }
    });
  } else if (fs.existsSync(legacyPublic)) {
    await server.register(import('@fastify/static'), {
      root: legacyPublic,
      prefix: '/',
      decorateReply: false,
    });
  }

  // 18. Listen
  const port = config.gateway?.port || 18181;
  const host = config.gateway?.host || '0.0.0.0';

  // Issue the setup token just before listening so little of its lifetime is
  // spent booting; its digest is committed before the token is shown.
  const showSetupToken = await issueBootSetupToken({ db, tenantId, auditService, log: _bootLog, firstRun: seed.isFirstRun });

  await server.listen({ port, host });
  showSetupToken?.(`http://${host === '0.0.0.0' ? 'localhost' : host}:${port}/setup`);

  _bootLog.info(
    { port, host, telegram: !!channelRegistry.telegram, whatsapp: !!channelRegistry.whatsapp, tools: toolRegistry.size },
    `Kairo listening on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`,
  );

  // 19. Daily memory consolidation — runs every 24h, consolidates session notes → PROFILE.md
  const CONSOLIDATION_INTERVAL_MS = DAILY_INTERVAL_MS;
  const consolidationTimer = setInterval(async () => {
    try {
      const { consolidateMemory } = await import('./agent/auto-memory.js');
      const scopesDir = path.join(config.agent.workspace, 'scopes');
      if (!fs.existsSync(scopesDir)) return;

      const scopes = fs.readdirSync(scopesDir, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => d.name);

      // Maintenance runs for no one in particular: it bills the workspace and
      // stops as soon as the workspace limit is reached (checked per scope,
      // since each consolidation spends).
      const workspaceBudgetAllows = async (): Promise<boolean> => {
        if ((await checkBudget(db, config, tenantId)).allowed) return true;
        _bootLog.info('Memory consolidation stopped: workspace spending limit reached');
        return false;
      };
      const consolidationCallLLM = createRecordingCaller(usageRecording, { tenantId, defaultPurpose: 'memory' });

      for (const scopeKey of scopes) {
        if (!(await workspaceBudgetAllows())) return;
        try {
          await consolidateMemory({
            config,
            callLLM: consolidationCallLLM,
            scopeKey,
          });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error(`Memory consolidation failed for ${scopeKey}: ${msg}`);
        }
      }

      // Also consolidate global memory (web/API users without scope)
      if (!(await workspaceBudgetAllows())) return;
      try {
        await consolidateMemory({
          config,
          callLLM: consolidationCallLLM,
          scopeKey: null,
        });
      } catch { /* non-critical */ }
    } catch (e) {
      console.error('Memory consolidation error:', e);
    }
  }, CONSOLIDATION_INTERVAL_MS);
  consolidationTimer.unref();

  // 19b. Daily database backup — SQLite uses native backup(), PG uses pg_dump
  const backupPrefix = dbDialect === 'sqlite' ? 'gateway.db.backup-' : 'gateway.pg.backup-';
  let backupTimer: ReturnType<typeof setInterval> | null = null;
  {
    const runBackup = async () => {
      try {
        const date = new Date().toISOString().slice(0, 10);
        const ext = dbDialect === 'sqlite' ? '' : '.dump';
        const backupPath = path.join(stateDir, `${backupPrefix}${date}${ext}`);
        if (fs.existsSync(backupPath)) return;
        await db.backup(backupPath);
        _bootLog.info({ path: backupPath }, 'DB backup complete');
        const files = fs.readdirSync(stateDir).filter(f => f.startsWith(backupPrefix)).sort();
        while (files.length > SQLITE_BACKUP_RETENTION) {
          const old = files.shift()!;
          try { fs.unlinkSync(path.join(stateDir, old)); } catch { /* ignore */ }
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!msg.includes('not found')) {
          console.error('DB backup failed:', msg);
          emitFailure({
            type: ALERT_TYPES.SYSTEM_BACKUP_FAILED,
            severity: 'warning',
            source: 'core',
            labels: { source: 'core', dialect: dbDialect },
            title: 'Database backup failed',
            message: `Backup failed: ${msg}`,
          });
        }
      }
    };
    backupTimer = setInterval(async () => {
      await runBackup();
      await alertManager.cleanupHistory();
    }, DAILY_INTERVAL_MS);
    backupTimer.unref();
    setTimeout(runBackup, SQLITE_BACKUP_STARTUP_DELAY_MS);
  }

  // 20. Graceful shutdown
  const shutdown = async (): Promise<void> => {
    _bootLog.info('Shutting down...');

    // Stop channels
    if (channelRegistry.telegram) {
      try {
        await channelRegistry.telegram.stop();
      } catch {
        /* ignore */
      }
    }
    if (channelRegistry.whatsapp) {
      try {
        await channelRegistry.whatsapp.stop();
      } catch {
        /* ignore */
      }
    }

    // Stop webchat cleanup interval
    stopWebchatCleanup();

    // Stop memory consolidation timer
    clearInterval(consolidationTimer);
    if (backupTimer) clearInterval(backupTimer);

    // Stop alerts
    channelProbe.stop();
    alertManager.stop();

    // Stop scheduler
    scheduler.stop();

    // Shutdown MCP bridge
    await mcpBridge.shutdown();

    // Shutdown browser sessions
    if (sharedServices.browserManager?.shutdown) {
      await sharedServices.browserManager.shutdown();
    }

    // Stop sandbox containers
    if (sandboxManager) {
      await sandboxManager.destroyAll();
    }

    // Stop media cleanup
    mediaStore.stopCleanup();

    // Stop memory system
    memorySystem.close();

    // Close server
    await server.close();

    // Close database
    await db.close();

    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err: unknown) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
