<script lang="ts">
  import { onMount } from 'svelte';
  import { getConfig, getSystemInfo, updateConfig, saveFullConfig, getToolsConfig, saveEmailCredentials, testEmailConnection, downloadExport, importState, getToolList, getToolPermissions, saveToolPermissions, getSandboxStatus, stopSandboxContainer, stopAllSandboxContainers } from '$lib/api';
  import type { ToolMeta, SandboxStatus } from '$lib/api';
  import { logout } from '$lib/stores/auth.svelte';
  import { goto } from '$app/navigation';
  import { MODEL_CHOICE_DEFAULT, MODEL_CHOICE_OPTIONS, MODEL_CHOICE_PATH } from '$lib/constants';
  import { getTheme, setTheme } from '$lib/stores/theme.svelte';
  import type { Theme } from '$lib/stores/theme.svelte';

  let config: Record<string, unknown> | null = $state(null);
  let system: Record<string, unknown> | null = $state(null);
  let loading = $state(true);
  let toolsMeta: ToolMeta[] = $state([]);

  // Tool Permissions
  const DEFAULT_POWER_USER_TOOLS = ['exec', 'manage_cron', 'write_file', 'browse', 'image_generate'];
  let allTools: Array<{ name: string; description: string }> = $state([]);
  let permRole = $state('user');
  let permMap: Record<string, string> = $state({}); // toolName → 'allow'|'deny'
  let permLoading = $state(false);
  let permSaving = $state(false);
  let permMsg = $state('');

  async function loadToolPerms() {
    permLoading = true;
    permMsg = '';
    try {
      if (allTools.length === 0) {
        allTools = await getToolList();
      }
      const data = await getToolPermissions(permRole);
      // Build map: start with defaults, then override from DB rules
      const map: Record<string, string> = {};
      for (const t of allTools) {
        map[t.name] = DEFAULT_POWER_USER_TOOLS.includes(t.name) ? 'power_user' : 'allow';
      }
      for (const rule of data.rules) {
        for (const t of allTools) {
          const pat = rule.tool_pattern;
          if (pat === t.name || pat === '*' || (pat.endsWith('*') && t.name.startsWith(pat.slice(0, -1)))) {
            map[t.name] = rule.permission;
          }
        }
      }
      permMap = map;
    } catch { permMsg = 'Failed to load'; }
    finally { permLoading = false; }
  }

  async function savePerms() {
    permSaving = true;
    permMsg = '';
    try {
      // Save ALL permission rules (including allow) so explicit settings are preserved
      const permissions = Object.entries(permMap)
        .map(([toolPattern, permission]) => ({ toolPattern, permission }));
      await saveToolPermissions(permRole, permissions);
      permMsg = 'Saved';
      setTimeout(() => permMsg = '', 2000);
    } catch { permMsg = 'Save failed'; }
    finally { permSaving = false; }
  }

  // Export/Import
  let importing = $state(false);
  let importMsg = $state('');
  let importFileInput: HTMLInputElement | undefined = $state();

  async function handleImport() {
    const file = importFileInput?.files?.[0];
    if (!file) return;
    importing = true;
    importMsg = '';
    try {
      const result = await importState(file);
      importMsg = result.message || 'Import complete. Restart the server to apply changes.';
    } catch (e: unknown) {
      importMsg = e instanceof Error ? e.message : 'Import failed';
    } finally {
      importing = false;
      if (importFileInput) importFileInput.value = '';
    }
  }

  // Email SMTP credentials
  let emailUser = $state('');
  let emailPass = $state('');
  let emailCredsSaving = $state(false);
  let emailCredsMsg = $state('');
  let emailTesting = $state(false);
  let emailTestResult = $state<{ success: boolean; error?: string } | null>(null);

  // Sandbox
  let sandboxStatus: SandboxStatus | null = $state(null);
  let sandboxLoading = $state(false);

  async function loadSandboxStatus() {
    sandboxLoading = true;
    try {
      sandboxStatus = await getSandboxStatus();
    } catch { sandboxStatus = null; }
    finally { sandboxLoading = false; }
  }

  async function handleStopContainer(userId: string, sessionId: string) {
    await stopSandboxContainer(userId, sessionId);
    await loadSandboxStatus();
  }

  async function handleStopAll() {
    await stopAllSandboxContainers();
    await loadSandboxStatus();
  }

  // Per-field feedback: key = dot path, value = { msg, ok }
  let feedback: Record<string, { msg: string; ok: boolean }> = $state({});
  let saving: Record<string, boolean> = $state({});

  // Raw JSON editor state
  let showRawJson = $state(false);
  let rawJsonText = $state('');
  let rawJsonError = $state('');
  let rawJsonSaving = $state(false);
  let rawJsonDirty = $state(false);

  async function loadData() {
    loading = true;
    try {
      const [configData, systemData, toolsData] = await Promise.all([
        getConfig().catch(() => ({ config: null })),
        getSystemInfo().catch(() => null),
        getToolsConfig().catch(() => ({ tools: [] })),
      ]);
      config = configData.config;
      system = systemData;
      toolsMeta = toolsData.tools || [];
    } catch (e) {
      console.error('Failed to load settings:', e);
    } finally {
      loading = false;
    }
  }

  /** Read a nested value from config by dot path */
  function getVal(dotPath: string): unknown {
    if (!config) return undefined;
    const parts = dotPath.split('.');
    let current: unknown = config;
    for (const part of parts) {
      if (current == null || typeof current !== 'object') return undefined;
      current = (current as Record<string, unknown>)[part];
    }
    return current;
  }

  /** Update a nested value in local config state */
  function setLocalVal(dotPath: string, value: unknown) {
    if (!config) return;
    const parts = dotPath.split('.');
    let current: Record<string, unknown> = config;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts[i];
      if (!(key in current) || typeof current[key] !== 'object' || current[key] === null) {
        current[key] = {};
      }
      current = current[key] as Record<string, unknown>;
    }
    current[parts[parts.length - 1]] = value;
    config = { ...config }; // trigger reactivity
  }

  async function saveField(dotPath: string, value: unknown) {
    saving = { ...saving, [dotPath]: true };
    feedback = { ...feedback, [dotPath]: { msg: '', ok: true } };
    try {
      await updateConfig(dotPath, value);
      setLocalVal(dotPath, value);
      feedback = { ...feedback, [dotPath]: { msg: 'Saved', ok: true } };
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : 'Save failed';
      feedback = { ...feedback, [dotPath]: { msg, ok: false } };
    } finally {
      saving = { ...saving, [dotPath]: false };
      if (feedback[dotPath]?.ok) {
        setTimeout(() => {
          if (feedback[dotPath]?.ok) {
            feedback = { ...feedback, [dotPath]: { msg: '', ok: true } };
          }
        }, 3000);
      }
    }
  }

  async function saveStringField(dotPath: string, event: Event) {
    const input = event.target as HTMLInputElement;
    await saveField(dotPath, input.value);
  }

  async function saveNumberField(dotPath: string, event: Event) {
    const input = event.target as HTMLInputElement;
    const num = Number(input.value);
    if (isNaN(num)) {
      feedback = { ...feedback, [dotPath]: { msg: 'Must be a number', ok: false } };
      return;
    }
    await saveField(dotPath, num);
  }

  async function saveToggle(dotPath: string, current: boolean) {
    await saveField(dotPath, !current);
  }

  // Full config viewer/editor
  let configViewMode: 'view' | 'edit' = $state('view');

  function getFullConfigJson(): string {
    if (!config) return '{}';
    const clean: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(config)) {
      if (key.startsWith('_')) continue;
      clean[key] = val;
    }
    return JSON.stringify(clean, null, 2);
  }

  function refreshRawJson() {
    rawJsonText = getFullConfigJson();
  }

  function handleRawJsonInput(event: Event) {
    rawJsonText = (event.target as HTMLTextAreaElement).value;
    rawJsonDirty = true;
    rawJsonError = '';
    try {
      JSON.parse(rawJsonText);
    } catch (e) {
      rawJsonError = `Invalid JSON: ${(e as Error).message}`;
    }
  }

  async function saveRawJson() {
    rawJsonError = '';
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawJsonText);
    } catch (e) {
      rawJsonError = `Invalid JSON: ${(e as Error).message}`;
      return;
    }
    rawJsonSaving = true;
    try {
      await saveFullConfig(parsed);
      rawJsonDirty = false;
      configViewMode = 'view';
      await loadData();
      rawJsonError = '';
    } catch (e: unknown) {
      rawJsonError = e instanceof Error ? e.message : 'Save failed';
    } finally {
      rawJsonSaving = false;
    }
  }

  function resetRawJson() {
    refreshRawJson();
    rawJsonDirty = false;
    rawJsonError = '';
    configViewMode = 'view';
  }

  async function handleSaveEmailCreds() {
    if (!emailUser && !emailPass) return;
    emailCredsSaving = true;
    emailCredsMsg = '';
    try {
      await saveEmailCredentials({ user: emailUser || undefined, pass: emailPass || undefined });
      emailCredsMsg = 'Credentials saved';
      emailPass = '';
      setTimeout(() => { emailCredsMsg = ''; }, 5000);
    } catch (e: unknown) {
      emailCredsMsg = e instanceof Error ? e.message : 'Failed';
    } finally {
      emailCredsSaving = false;
    }
  }

  async function handleTestEmail() {
    emailTesting = true;
    emailTestResult = null;
    try {
      emailTestResult = await testEmailConnection(
        emailUser || emailPass ? { user: emailUser || undefined, pass: emailPass || undefined } : undefined,
      );
    } catch (e: unknown) {
      emailTestResult = { success: false, error: e instanceof Error ? e.message : 'Test failed' };
    } finally {
      emailTesting = false;
    }
  }

  function handleLogout() {
    logout();
    goto('/login');
  }

  onMount(() => { loadData(); loadSandboxStatus(); });
</script>

<svelte:head>
  <title>Settings - Admin - Kairo</title>
</svelte:head>

<div class="settings-page">
  <div class="page-header">
    <h1 class="page-title">Settings</h1>
    <p class="page-desc">System configuration and preferences.</p>
  </div>

  {#if loading}
    <div class="loading"><span class="spinner"></span> Loading...</div>
  {:else if !config}
    <div class="loading">Unable to load configuration.</div>
  {:else}
    <!-- Agent Settings -->
    <div class="section">
      <h2 class="section-title">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--agent)">
          <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
          <circle cx="12" cy="7" r="4"></circle>
        </svg>
        Agent
      </h2>
      <div class="card settings-card">
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="agent-name">Agent Name</label>
            <span class="field-hint">Display name for the assistant</span>
          </div>
          <div class="field-control">
            <div class="input-action">
              <input
                id="agent-name"
                class="input"
                type="text"
                value={getVal('agent.name') ?? ''}
                onblur={(e) => saveStringField('agent.name', e)}
                onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
              />
              {#if saving['agent.name']}<span class="field-spinner"><span class="spinner"></span></span>{/if}
            </div>
            {#if feedback['agent.name']?.msg}
              <span class="field-feedback" class:ok={feedback['agent.name'].ok} class:err={!feedback['agent.name'].ok}>
                {feedback['agent.name'].msg}
              </span>
            {/if}
          </div>
        </div>
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="agent-maxToolRounds">Max Tool Rounds</label>
            <span class="field-hint">Maximum tool call iterations per turn (min: 1)</span>
          </div>
          <div class="field-control">
            <div class="input-action">
              <input
                id="agent-maxToolRounds"
                class="input input-narrow"
                type="number"
                min="1"
                value={getVal('agent.maxToolRounds') ?? 25}
                onblur={(e) => saveNumberField('agent.maxToolRounds', e)}
                onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
              />
              {#if saving['agent.maxToolRounds']}<span class="field-spinner"><span class="spinner"></span></span>{/if}
            </div>
            {#if feedback['agent.maxToolRounds']?.msg}
              <span class="field-feedback" class:ok={feedback['agent.maxToolRounds'].ok} class:err={!feedback['agent.maxToolRounds'].ok}>
                {feedback['agent.maxToolRounds'].msg}
              </span>
            {/if}
          </div>
        </div>
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="agent-compactionThreshold">Compaction Threshold</label>
            <span class="field-hint">Context usage ratio that triggers compaction (0 - 1)</span>
          </div>
          <div class="field-control">
            <div class="input-action">
              <input
                id="agent-compactionThreshold"
                class="input input-narrow"
                type="number"
                min="0"
                max="1"
                step="0.05"
                value={getVal('agent.compactionThreshold') ?? 0.75}
                onblur={(e) => saveNumberField('agent.compactionThreshold', e)}
                onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
              />
              {#if saving['agent.compactionThreshold']}<span class="field-spinner"><span class="spinner"></span></span>{/if}
            </div>
            {#if feedback['agent.compactionThreshold']?.msg}
              <span class="field-feedback" class:ok={feedback['agent.compactionThreshold'].ok} class:err={!feedback['agent.compactionThreshold'].ok}>
                {feedback['agent.compactionThreshold'].msg}
              </span>
            {/if}
          </div>
        </div>
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="agent-keepRecentMessages">Keep Recent Messages</label>
            <span class="field-hint">Messages to preserve after compaction (min: 0)</span>
          </div>
          <div class="field-control">
            <div class="input-action">
              <input
                id="agent-keepRecentMessages"
                class="input input-narrow"
                type="number"
                min="0"
                value={getVal('agent.keepRecentMessages') ?? 10}
                onblur={(e) => saveNumberField('agent.keepRecentMessages', e)}
                onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
              />
              {#if saving['agent.keepRecentMessages']}<span class="field-spinner"><span class="spinner"></span></span>{/if}
            </div>
            {#if feedback['agent.keepRecentMessages']?.msg}
              <span class="field-feedback" class:ok={feedback['agent.keepRecentMessages'].ok} class:err={!feedback['agent.keepRecentMessages'].ok}>
                {feedback['agent.keepRecentMessages'].msg}
              </span>
            {/if}
          </div>
        </div>
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="agent-toolTimeout">Tool Timeout (seconds)</label>
            <span class="field-hint">Safety net for tool execution. Tools with their own timeout (exec, web_fetch) are unaffected. 0 = unlimited</span>
          </div>
          <div class="field-control">
            <div class="input-action">
              <input
                id="agent-toolTimeout"
                class="input input-narrow"
                type="number"
                min="0"
                value={getVal('agent.toolTimeout') ?? 120}
                onblur={(e) => saveNumberField('agent.toolTimeout', e)}
                onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
              />
              {#if saving['agent.toolTimeout']}<span class="field-spinner"><span class="spinner"></span></span>{/if}
            </div>
            {#if feedback['agent.toolTimeout']?.msg}
              <span class="field-feedback" class:ok={feedback['agent.toolTimeout'].ok} class:err={!feedback['agent.toolTimeout'].ok}>
                {feedback['agent.toolTimeout'].msg}
              </span>
            {/if}
          </div>
        </div>
      </div>
    </div>

    <!-- Budget Settings -->
    <div class="section">
      <h2 class="section-title">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--warning, #d97706)">
          <line x1="12" y1="1" x2="12" y2="23"></line>
          <path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"></path>
        </svg>
        Workspace Spending Limits
      </h2>
      <div class="card settings-card">
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="budget-dailyCap">Daily Cap (USD)</label>
            <span class="field-hint">Maximum chat spend per day for everyone combined. 0 = unlimited. When reached, new messages are refused until midnight ({getVal('agent.timezone') || 'UTC'})</span>
          </div>
          <div class="field-control">
            <div class="input-action">
              <input
                id="budget-dailyCap"
                class="input input-narrow"
                type="number"
                min="0"
                step="0.5"
                value={getVal('agent.budget.dailyCapUsd') ?? 0}
                onblur={(e) => saveNumberField('agent.budget.dailyCapUsd', e)}
                onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
              />
              {#if saving['agent.budget.dailyCapUsd']}<span class="field-spinner"><span class="spinner"></span></span>{/if}
            </div>
            {#if feedback['agent.budget.dailyCapUsd']?.msg}
              <span class="field-feedback" class:ok={feedback['agent.budget.dailyCapUsd'].ok} class:err={!feedback['agent.budget.dailyCapUsd'].ok}>
                {feedback['agent.budget.dailyCapUsd'].msg}
              </span>
            {/if}
          </div>
        </div>
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="budget-monthlyCap">Monthly Cap (USD)</label>
            <span class="field-hint">Maximum chat spend per month for everyone combined. 0 = unlimited. When reached, new messages are refused until the 1st ({getVal('agent.timezone') || 'UTC'})</span>
          </div>
          <div class="field-control">
            <div class="input-action">
              <input
                id="budget-monthlyCap"
                class="input input-narrow"
                type="number"
                min="0"
                step="1"
                value={getVal('agent.budget.monthlyCapUsd') ?? 0}
                onblur={(e) => saveNumberField('agent.budget.monthlyCapUsd', e)}
                onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
              />
              {#if saving['agent.budget.monthlyCapUsd']}<span class="field-spinner"><span class="spinner"></span></span>{/if}
            </div>
            {#if feedback['agent.budget.monthlyCapUsd']?.msg}
              <span class="field-feedback" class:ok={feedback['agent.budget.monthlyCapUsd'].ok} class:err={!feedback['agent.budget.monthlyCapUsd'].ok}>
                {feedback['agent.budget.monthlyCapUsd'].msg}
              </span>
            {/if}
          </div>
        </div>
      </div>
    </div>

    <!-- Security Settings -->
    <div class="section">
      <h2 class="section-title">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--red, #f43f5e)">
          <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
          <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
        </svg>
        Security
      </h2>
      <div class="card settings-card">
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="pii-redaction">PII Redaction</label>
            <span class="field-hint">Detect and redact personally identifiable information (email, phone, SSN, credit card, NRIC) in agent output. Applies to all channels</span>
          </div>
          <div class="field-control">
            <button
              class="toggle-btn"
              class:active={!!getVal('agent.piiRedaction')}
              onclick={() => saveToggle('agent.piiRedaction', !!getVal('agent.piiRedaction'))}
              disabled={!!saving['agent.piiRedaction']}
            >
              <span class="toggle-track"><span class="toggle-thumb"></span></span>
              <span class="toggle-label">{getVal('agent.piiRedaction') ? 'On' : 'Off'}</span>
            </button>
            {#if feedback['agent.piiRedaction']?.msg}
              <span class="field-feedback" class:ok={feedback['agent.piiRedaction'].ok} class:err={!feedback['agent.piiRedaction'].ok}>
                {feedback['agent.piiRedaction'].msg}
              </span>
            {/if}
          </div>
        </div>
      </div>
    </div>

    <!-- Response Format Settings -->
    <div class="section">
      <h2 class="section-title">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent)">
          <polyline points="16 18 22 12 16 6"></polyline>
          <polyline points="8 6 2 12 8 18"></polyline>
        </svg>
        Response Format
      </h2>
      <div class="card settings-card">
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="response-format-type">Output Mode</label>
            <span class="field-hint">Force the LLM to produce structured output. "JSON Object" requires all responses to be valid JSON — use only with API consumers, not chat channels</span>
          </div>
          <div class="field-control">
            <select
              id="response-format-type"
              class="select-input"
              disabled={!!saving['agent.responseFormat.type']}
              value={getVal('agent.responseFormat.type') || 'none'}
              onchange={(e) => saveField('agent.responseFormat.type', (e.target as HTMLSelectElement).value)}
            >
              <option value="none">None (default)</option>
              <option value="json_object">JSON Object</option>
            </select>
            {#if feedback['agent.responseFormat.type']?.msg}
              <span class="field-feedback" class:ok={feedback['agent.responseFormat.type'].ok} class:err={!feedback['agent.responseFormat.type'].ok}>
                {feedback['agent.responseFormat.type'].msg}
              </span>
            {/if}
          </div>
        </div>
      </div>
    </div>

    <!-- Thinking Settings -->
    <div class="section">
      <h2 class="section-title">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent)">
          <path d="M12 2a8 8 0 0 0-8 8c0 3.4 2.1 6.3 5 7.4V20h6v-2.6c2.9-1.1 5-4 5-7.4a8 8 0 0 0-8-8z"></path>
          <line x1="10" y1="22" x2="14" y2="22"></line>
        </svg>
        Extended Thinking
      </h2>
      <div class="card settings-card">
        <div class="field-row">
          <div class="field-info">
            <label class="field-label">Enable Extended Thinking</label>
            <span class="field-hint">Show the LLM's chain-of-thought reasoning process</span>
          </div>
          <div class="field-control">
            <button
              class="toggle-btn"
              class:active={!!getVal('agent.thinking.enabled')}
              role="switch"
              aria-checked={!!getVal('agent.thinking.enabled')}
              disabled={!!saving['agent.thinking.enabled']}
              onclick={() => saveToggle('agent.thinking.enabled', !!getVal('agent.thinking.enabled'))}
              aria-label="Toggle extended thinking"
            >
              <span class="toggle-track"><span class="toggle-thumb"></span></span>
              <span class="toggle-label">{getVal('agent.thinking.enabled') ? 'Enabled' : 'Disabled'}</span>
            </button>
            {#if feedback['agent.thinking.enabled']?.msg}
              <span class="field-feedback" class:ok={feedback['agent.thinking.enabled'].ok} class:err={!feedback['agent.thinking.enabled'].ok}>
                {feedback['agent.thinking.enabled'].msg}
              </span>
            {/if}
          </div>
        </div>
        {#if getVal('agent.thinking.enabled')}
          <div class="field-row sub-field">
            <div class="field-info">
              <label class="field-label" for="thinking-budgetTokens">Budget Tokens</label>
              <span class="field-hint">Token budget for thinking (min 1024)</span>
            </div>
            <div class="field-control">
              <div class="input-action">
                <input
                  id="thinking-budgetTokens"
                  class="input input-narrow"
                  type="number"
                  min="1024"
                  value={getVal('agent.thinking.budgetTokens') ?? 10000}
                  onblur={(e) => saveNumberField('agent.thinking.budgetTokens', e)}
                  onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                />
                {#if saving['agent.thinking.budgetTokens']}<span class="field-spinner"><span class="spinner"></span></span>{/if}
              </div>
              {#if feedback['agent.thinking.budgetTokens']?.msg}
                <span class="field-feedback" class:ok={feedback['agent.thinking.budgetTokens'].ok} class:err={!feedback['agent.thinking.budgetTokens'].ok}>
                  {feedback['agent.thinking.budgetTokens'].msg}
                </span>
              {/if}
            </div>
          </div>
          <div class="field-row sub-field">
            <div class="field-info">
              <label class="field-label">Show in Web Chat</label>
              <span class="field-hint">Display thinking in the web UI</span>
            </div>
            <div class="field-control">
              <button
                class="toggle-btn"
                class:active={!!getVal('agent.thinking.showThinking.web')}
                role="switch"
                aria-checked={!!getVal('agent.thinking.showThinking.web')}
                disabled={!!saving['agent.thinking.showThinking.web']}
                onclick={() => saveToggle('agent.thinking.showThinking.web', !!getVal('agent.thinking.showThinking.web'))}
                aria-label="Toggle web thinking visibility"
              >
                <span class="toggle-track"><span class="toggle-thumb"></span></span>
                <span class="toggle-label">{getVal('agent.thinking.showThinking.web') ? 'On' : 'Off'}</span>
              </button>
              {#if feedback['agent.thinking.showThinking.web']?.msg}
                <span class="field-feedback" class:ok={feedback['agent.thinking.showThinking.web'].ok} class:err={!feedback['agent.thinking.showThinking.web'].ok}>
                  {feedback['agent.thinking.showThinking.web'].msg}
                </span>
              {/if}
            </div>
          </div>
          <div class="field-row sub-field">
            <div class="field-info">
              <label class="field-label">Show in Telegram</label>
              <span class="field-hint">Send thinking as a separate message in Telegram</span>
            </div>
            <div class="field-control">
              <button
                class="toggle-btn"
                class:active={!!getVal('agent.thinking.showThinking.telegram')}
                role="switch"
                aria-checked={!!getVal('agent.thinking.showThinking.telegram')}
                disabled={!!saving['agent.thinking.showThinking.telegram']}
                onclick={() => saveToggle('agent.thinking.showThinking.telegram', !!getVal('agent.thinking.showThinking.telegram'))}
                aria-label="Toggle Telegram thinking visibility"
              >
                <span class="toggle-track"><span class="toggle-thumb"></span></span>
                <span class="toggle-label">{getVal('agent.thinking.showThinking.telegram') ? 'On' : 'Off'}</span>
              </button>
              {#if feedback['agent.thinking.showThinking.telegram']?.msg}
                <span class="field-feedback" class:ok={feedback['agent.thinking.showThinking.telegram'].ok} class:err={!feedback['agent.thinking.showThinking.telegram'].ok}>
                  {feedback['agent.thinking.showThinking.telegram'].msg}
                </span>
              {/if}
            </div>
          </div>
          <div class="field-row sub-field">
            <div class="field-info">
              <label class="field-label">Show in WhatsApp</label>
              <span class="field-hint">Send thinking as a separate message in WhatsApp</span>
            </div>
            <div class="field-control">
              <button
                class="toggle-btn"
                class:active={!!getVal('agent.thinking.showThinking.whatsapp')}
                role="switch"
                aria-checked={!!getVal('agent.thinking.showThinking.whatsapp')}
                disabled={!!saving['agent.thinking.showThinking.whatsapp']}
                onclick={() => saveToggle('agent.thinking.showThinking.whatsapp', !!getVal('agent.thinking.showThinking.whatsapp'))}
                aria-label="Toggle WhatsApp thinking visibility"
              >
                <span class="toggle-track"><span class="toggle-thumb"></span></span>
                <span class="toggle-label">{getVal('agent.thinking.showThinking.whatsapp') ? 'On' : 'Off'}</span>
              </button>
              {#if feedback['agent.thinking.showThinking.whatsapp']?.msg}
                <span class="field-feedback" class:ok={feedback['agent.thinking.showThinking.whatsapp'].ok} class:err={!feedback['agent.thinking.showThinking.whatsapp'].ok}>
                  {feedback['agent.thinking.showThinking.whatsapp'].msg}
                </span>
              {/if}
            </div>
          </div>
        {/if}
      </div>
    </div>

    <!-- Model Indicator -->
    <div class="section">
      <h2 class="section-title">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--text-muted)">
          <path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path>
          <line x1="7" y1="7" x2="7.01" y2="7"></line>
        </svg>
        Model Indicator
      </h2>
      <div class="card settings-card">
        <div class="field-row">
          <div class="field-info">
            <label class="field-label">Model Indicator</label>
            <span class="field-hint">Show which model (Haiku, Sonnet, Opus) responded to each message. Display only — not stored in conversation history.</span>
          </div>
        </div>
        {#each [['Telegram', 'agent.showModelIndicator.telegram'], ['WhatsApp', 'agent.showModelIndicator.whatsapp'], ['Web Chat', 'agent.showModelIndicator.web']] as [label, path]}
        <div class="field-row sub-field">
          <div class="field-info">
            <label class="field-label" for="model-indicator-{path}">{label}</label>
          </div>
          <div class="field-control">
            <select
              id="model-indicator-{path}"
              class="select-input"
              disabled={!!saving[path]}
              value={getVal(path) || 'off'}
              onchange={(e) => saveField(path, (e.target as HTMLSelectElement).value)}
            >
              <option value="off">Off</option>
              <option value="admin_only">Admin only</option>
              <option value="all">All users</option>
            </select>
            {#if feedback[path]?.msg}
              <span class="field-feedback" class:ok={feedback[path].ok} class:err={!feedback[path].ok}>
                {feedback[path].msg}
              </span>
            {/if}
          </div>
        </div>
        {/each}
      </div>
    </div>

    <!-- Model Choice -->
    <div class="section">
      <h2 class="section-title">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--text-muted)">
          <polyline points="6 9 12 15 18 9"></polyline>
        </svg>
        Model Choice
      </h2>
      <div class="card settings-card">
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="model-choice">Who can choose a chat's model?</label>
            <span class="field-hint">
              Covers the chat's model picker, <code>/model</code>, inline tiers such as <code>@opus</code> and the REST API's <code>model</code> field.
              The choices are the configured primary model, fallback models and routing (fast and powerful) models; viewers and unlinked senders can never choose.
              Chats of people who may not choose run on Auto (routing or the primary model), except a group whose model a linked admin set
              and a model the administrator fixed in routing. Tightening this pauses choices already saved; loosening it again restores them.
              Auto and fallback can still use any configured model, and budgets always apply.
            </span>
          </div>
          <div class="field-control">
            <select
              id="model-choice"
              class="select-input"
              disabled={!!saving[MODEL_CHOICE_PATH]}
              value={getVal(MODEL_CHOICE_PATH) || MODEL_CHOICE_DEFAULT}
              onchange={(e) => saveField(MODEL_CHOICE_PATH, (e.target as HTMLSelectElement).value)}
            >
              {#each MODEL_CHOICE_OPTIONS as option (option.value)}
                <option value={option.value}>{option.label}</option>
              {/each}
            </select>
            {#if feedback[MODEL_CHOICE_PATH]?.msg}
              <span class="field-feedback" class:ok={feedback[MODEL_CHOICE_PATH].ok} class:err={!feedback[MODEL_CHOICE_PATH].ok}>
                {feedback[MODEL_CHOICE_PATH].msg}
              </span>
            {/if}
          </div>
        </div>
      </div>
    </div>

    <!-- Session Settings -->
    <div class="section">
      <h2 class="section-title">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--blue)">
          <circle cx="12" cy="12" r="10"></circle>
          <polyline points="12 6 12 12 16 14"></polyline>
        </svg>
        Sessions
      </h2>
      <div class="card settings-card">
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="session-resetHour">Reset Hour</label>
            <span class="field-hint">Hour of day (0-23) to auto-reset sessions</span>
          </div>
          <div class="field-control">
            <div class="input-action">
              <input
                id="session-resetHour"
                class="input input-narrow"
                type="number"
                min="0"
                max="23"
                value={getVal('session.resetHour') ?? 4}
                onblur={(e) => saveNumberField('session.resetHour', e)}
                onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
              />
              {#if saving['session.resetHour']}<span class="field-spinner"><span class="spinner"></span></span>{/if}
            </div>
            {#if feedback['session.resetHour']?.msg}
              <span class="field-feedback" class:ok={feedback['session.resetHour'].ok} class:err={!feedback['session.resetHour'].ok}>
                {feedback['session.resetHour'].msg}
              </span>
            {/if}
          </div>
        </div>
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="session-idleMinutes">Idle Minutes</label>
            <span class="field-hint">Minutes of inactivity before session resets (0 = disabled)</span>
          </div>
          <div class="field-control">
            <div class="input-action">
              <input
                id="session-idleMinutes"
                class="input input-narrow"
                type="number"
                min="0"
                value={getVal('session.idleMinutes') ?? 0}
                onblur={(e) => saveNumberField('session.idleMinutes', e)}
                onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
              />
              {#if saving['session.idleMinutes']}<span class="field-spinner"><span class="spinner"></span></span>{/if}
            </div>
            {#if feedback['session.idleMinutes']?.msg}
              <span class="field-feedback" class:ok={feedback['session.idleMinutes'].ok} class:err={!feedback['session.idleMinutes'].ok}>
                {feedback['session.idleMinutes'].msg}
              </span>
            {/if}
          </div>
        </div>
      </div>
    </div>

    <!-- Tool Toggles (dynamic from API) -->
    <div class="section">
      <h2 class="section-title">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--tool)">
          <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path>
        </svg>
        Tools
      </h2>
      <div class="card settings-card">
        {#each toolsMeta as tool (tool.key)}
          {#each tool.fields as field (field.key)}
            {#if field.type === 'boolean' && field.key === 'enabled'}
              <div class="field-row">
                <div class="field-info">
                  <label class="field-label">{tool.label}</label>
                  <span class="field-hint">{tool.hint}</span>
                </div>
                <div class="field-control">
                  <button
                    class="toggle-btn"
                    class:active={!!getVal(`tools.${tool.key}.${field.key}`)}
                    role="switch"
                    aria-checked={!!getVal(`tools.${tool.key}.${field.key}`)}
                    disabled={!!saving[`tools.${tool.key}.${field.key}`]}
                    onclick={() => saveToggle(`tools.${tool.key}.${field.key}`, !!getVal(`tools.${tool.key}.${field.key}`))}
                    aria-label="Toggle {tool.label}"
                  >
                    <span class="toggle-track"><span class="toggle-thumb"></span></span>
                    <span class="toggle-label">{getVal(`tools.${tool.key}.${field.key}`) ? 'Enabled' : 'Disabled'}</span>
                  </button>
                  {#if feedback[`tools.${tool.key}.${field.key}`]?.msg}
                    <span class="field-feedback" class:ok={feedback[`tools.${tool.key}.${field.key}`].ok} class:err={!feedback[`tools.${tool.key}.${field.key}`].ok}>
                      {feedback[`tools.${tool.key}.${field.key}`].msg}
                    </span>
                  {/if}
                </div>
              </div>
            {:else if field.type === 'boolean' && field.key !== 'enabled' && (!field.showWhen || getVal(`tools.${tool.key}.${field.showWhen}`))}
              <div class="field-row sub-field">
                <div class="field-info">
                  <label class="field-label">{field.label || field.key}</label>
                  {#if field.hint}<span class="field-hint">{field.hint}</span>{/if}
                </div>
                <div class="field-control">
                  <button
                    class="toggle-btn"
                    class:active={!!getVal(`tools.${tool.key}.${field.key}`)}
                    role="switch"
                    aria-checked={!!getVal(`tools.${tool.key}.${field.key}`)}
                    disabled={!!saving[`tools.${tool.key}.${field.key}`]}
                    onclick={() => saveToggle(`tools.${tool.key}.${field.key}`, !!getVal(`tools.${tool.key}.${field.key}`))}
                    aria-label="Toggle {field.label || field.key}"
                  >
                    <span class="toggle-track"><span class="toggle-thumb"></span></span>
                    <span class="toggle-label">{getVal(`tools.${tool.key}.${field.key}`) ? 'On' : 'Off'}</span>
                  </button>
                  {#if feedback[`tools.${tool.key}.${field.key}`]?.msg}
                    <span class="field-feedback" class:ok={feedback[`tools.${tool.key}.${field.key}`].ok} class:err={!feedback[`tools.${tool.key}.${field.key}`].ok}>
                      {feedback[`tools.${tool.key}.${field.key}`].msg}
                    </span>
                  {/if}
                </div>
              </div>
            {:else if field.type === 'number' && (!field.showWhen || getVal(`tools.${tool.key}.${field.showWhen}`))}
              <div class="field-row sub-field">
                <div class="field-info">
                  <label class="field-label" for="tools-{tool.key}-{field.key}">{field.label || field.key}</label>
                  {#if field.hint}<span class="field-hint">{field.hint}</span>{/if}
                </div>
                <div class="field-control">
                  <div class="input-action">
                    <input
                      id="tools-{tool.key}-{field.key}"
                      class="input input-narrow"
                      type="number"
                      min={field.min ?? 0}
                      value={getVal(`tools.${tool.key}.${field.key}`) ?? ''}
                      onblur={(e) => saveNumberField(`tools.${tool.key}.${field.key}`, e)}
                      onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                    />
                    {#if saving[`tools.${tool.key}.${field.key}`]}<span class="field-spinner"><span class="spinner"></span></span>{/if}
                  </div>
                  {#if feedback[`tools.${tool.key}.${field.key}`]?.msg}
                    <span class="field-feedback" class:ok={feedback[`tools.${tool.key}.${field.key}`].ok} class:err={!feedback[`tools.${tool.key}.${field.key}`].ok}>
                      {feedback[`tools.${tool.key}.${field.key}`].msg}
                    </span>
                  {/if}
                </div>
              </div>
            {:else if field.type === 'text' && (!field.showWhen || getVal(`tools.${tool.key}.${field.showWhen}`))}
              <div class="field-row sub-field">
                <div class="field-info">
                  <label class="field-label" for="tools-{tool.key}-{field.key}">{field.label || field.key}</label>
                  {#if field.hint}<span class="field-hint">{field.hint}</span>{/if}
                </div>
                <div class="field-control">
                  <div class="input-action">
                    <input
                      id="tools-{tool.key}-{field.key}"
                      class="input"
                      type="text"
                      value={getVal(`tools.${tool.key}.${field.key}`) ?? ''}
                      onblur={(e) => saveStringField(`tools.${tool.key}.${field.key}`, e)}
                      onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                    />
                    {#if saving[`tools.${tool.key}.${field.key}`]}<span class="field-spinner"><span class="spinner"></span></span>{/if}
                  </div>
                  {#if feedback[`tools.${tool.key}.${field.key}`]?.msg}
                    <span class="field-feedback" class:ok={feedback[`tools.${tool.key}.${field.key}`].ok} class:err={!feedback[`tools.${tool.key}.${field.key}`].ok}>
                      {feedback[`tools.${tool.key}.${field.key}`].msg}
                    </span>
                  {/if}
                </div>
              </div>
            {/if}
          {/each}
          <!-- Email SMTP credentials (special section) -->
          {#if tool.key === 'email' && getVal('tools.email.enabled')}
            <div class="field-row sub-field">
              <div class="field-info">
                <label class="field-label" for="email-user">SMTP Username</label>
                <span class="field-hint">Usually your email address</span>
              </div>
              <div class="field-control">
                <div class="input-action">
                  <input id="email-user" class="input" type="text" bind:value={emailUser} placeholder="user@example.com" />
                </div>
              </div>
            </div>
            <div class="field-row sub-field">
              <div class="field-info">
                <label class="field-label" for="email-pass">SMTP Password</label>
                <span class="field-hint">App password or SMTP password (stored in secrets, never in config)</span>
              </div>
              <div class="field-control">
                <div class="input-action">
                  <input id="email-pass" class="input" type="password" bind:value={emailPass} placeholder="app-password" />
                </div>
              </div>
            </div>
            <div class="field-row sub-field">
              <div class="field-info">
                <span class="field-label">Credentials</span>
              </div>
              <div class="field-control">
                <button class="btn btn-sm btn-primary" onclick={handleSaveEmailCreds} disabled={emailCredsSaving || (!emailUser && !emailPass)}>
                  {emailCredsSaving ? 'Saving...' : 'Save Credentials'}
                </button>
                <button class="btn btn-sm" onclick={handleTestEmail} disabled={emailTesting}>
                  {emailTesting ? 'Testing...' : 'Test Connection'}
                </button>
              </div>
            </div>
            {#if emailCredsMsg || emailTestResult}
              <div class="field-row sub-field">
                <div class="field-info"></div>
                <div class="field-control">
                  {#if emailCredsMsg}<span class="field-feedback ok">{emailCredsMsg}</span>{/if}
                  {#if emailTestResult}
                    <span class="field-feedback" class:ok={emailTestResult.success} class:err={!emailTestResult.success}>
                      {emailTestResult.success ? 'SMTP connection OK' : emailTestResult.error}
                    </span>
                  {/if}
                </div>
              </div>
            {/if}
          {/if}
        {/each}
      </div>
    </div>

    <!-- Tool Permissions -->
    <div class="section">
      <h2 class="section-title">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--orange)">
          <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
          <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
        </svg>
        Tool Permissions
      </h2>
      <div class="card settings-card" style="padding: 16px 22px;">
        <p class="field-hint" style="margin-bottom: 12px;">Control which tools the "User" role can access. Changes apply to all users with this role immediately. Tools marked as restricted are only available to admin or users with the Power User flag (toggle per user on the <a href="/admin/users" style="color: var(--accent);">Users page</a>).</p>
        <div class="form-row" style="margin-bottom: 12px;">
          <label class="field-label">Role</label>
          <select class="input" style="max-width: 200px;" bind:value={permRole} onchange={() => loadToolPerms()}>
            <option value="user">User</option>
          </select>
          {#if permMsg}<span class="field-hint" style="margin-left: 8px;">{permMsg}</span>{/if}
        </div>
        {#if permLoading}
          <span class="spinner"></span>
        {:else if allTools.length > 0}
          <div class="perm-grid">
            {#each allTools as tool}
              {@const isMcp = tool.name.startsWith('mcp__')}
              <div class="perm-row" class:mcp={isMcp}>
                <div class="perm-tool">
                  <span class="perm-name">{tool.name}</span>
                  {#if isMcp}<span class="perm-badge mcp">MCP</span>{/if}
                </div>
                <div class="perm-toggle">
                  <select class="input input-sm" bind:value={permMap[tool.name]}>
                    <option value="allow">Allow</option>
                    <option value="power_user">Power User only</option>
                    <option value="confirm">Confirm first</option>
                    <option value="deny">Deny</option>
                  </select>
                </div>
              </div>
            {/each}
          </div>
          <div style="margin-top: 12px;">
            <button class="btn btn-primary" onclick={savePerms} disabled={permSaving}>
              {permSaving ? 'Saving...' : 'Save Permissions'}
            </button>
          </div>
        {:else}
          <button class="btn btn-sm" onclick={loadToolPerms}>Load Tool Permissions</button>
        {/if}
      </div>
    </div>

    <!-- Full Configuration -->
    <div class="section">
      <button class="collapse-toggle" onclick={() => { showRawJson = !showRawJson; if (showRawJson) { refreshRawJson(); configViewMode = 'view'; } }}>
        <svg
          width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
          class="collapse-chevron" class:open={showRawJson}
        >
          <polyline points="9 18 15 12 9 6"></polyline>
        </svg>
        <h2 class="section-title" style="margin-bottom: 0;">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--yellow)">
            <polyline points="16 18 22 12 16 6"></polyline>
            <polyline points="8 6 2 12 8 18"></polyline>
          </svg>
          Full Configuration
        </h2>
      </button>
      {#if showRawJson}
        <div class="card raw-editor-card">
          <div class="raw-editor-header">
            <span class="raw-editor-hint">
              {#if configViewMode === 'view'}
                Read-only view of config.json. Secrets are masked.
              {:else}
                Editing config.json — secrets are preserved on save.
              {/if}
            </span>
            {#if configViewMode === 'view'}
              <button class="btn btn-xs" onclick={() => { configViewMode = 'edit'; refreshRawJson(); }} aria-label="Edit configuration">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
                  <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
                </svg>
                Edit
              </button>
            {/if}
          </div>
          {#if configViewMode === 'view'}
            <pre class="raw-editor-pre">{getFullConfigJson()}</pre>
          {:else}
            <div class="raw-editor-warning">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
                <line x1="12" y1="9" x2="12" y2="13"></line>
                <line x1="12" y1="17" x2="12.01" y2="17"></line>
              </svg>
              Edit carefully — invalid changes may break the gateway.
            </div>
            <textarea
              class="raw-editor-textarea"
              spellcheck="false"
              value={rawJsonText}
              oninput={handleRawJsonInput}
              rows="24"
            ></textarea>
            {#if rawJsonError}
              <div class="raw-editor-error">{rawJsonError}</div>
            {/if}
            <div class="raw-editor-actions">
              <button class="btn btn-sm" onclick={resetRawJson}>Cancel</button>
              <button
                class="btn btn-sm btn-primary"
                disabled={!rawJsonDirty || !!rawJsonError || rawJsonSaving}
                onclick={saveRawJson}
              >
                {#if rawJsonSaving}<span class="spinner"></span>{/if}
                {rawJsonSaving ? 'Saving...' : 'Save'}
              </button>
            </div>
          {/if}
        </div>
      {/if}
    </div>

    <!-- System Info -->
    {#if system}
      <div class="section">
        <h2 class="section-title">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--blue)">
            <circle cx="12" cy="12" r="10"></circle>
            <line x1="12" y1="16" x2="12" y2="12"></line>
            <line x1="12" y1="8" x2="12.01" y2="8"></line>
          </svg>
          System Information
        </h2>
        <div class="card settings-card">
          {#each Object.entries(system) as [key, val]}
            <div class="field-row">
              <div class="field-info">
                <span class="field-label">{key}</span>
              </div>
              <div class="field-control">
                {#if val && typeof val === 'object'}
                  <div class="system-value system-object">
                    {#each Object.entries(val as Record<string, unknown>) as [k, v]}
                      <div class="system-kv"><span class="system-key">{k}:</span> {String(v)}</div>
                    {/each}
                  </div>
                {:else}
                  <span class="system-value">{String(val)}</span>
                {/if}
              </div>
            </div>
          {/each}
        </div>
      </div>
    {/if}

    <!-- Debug -->
    <div class="section">
      <h2 class="section-title">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent)">
          <path d="M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z"></path>
          <line x1="12" y1="8" x2="12" y2="12"></line>
          <line x1="12" y1="16" x2="12.01" y2="16"></line>
        </svg>
        Debug
      </h2>
      <div class="card settings-card">
        <div class="field-row">
          <div class="field-info">
            <label class="field-label">Record LLM Requests</label>
            <span class="field-hint">Log every LLM call (system prompt + messages + response) to <code>workspace/debug/llm-requests/YYYY-MM-DD.jsonl</code>. Use the Sessions page to copy any turn's prompt for debugging.</span>
          </div>
          <div class="field-control">
            <button
              class="toggle-btn"
              class:active={!!getVal('agent.debug.recordPrompt')}
              role="switch"
              aria-checked={!!getVal('agent.debug.recordPrompt')}
              disabled={!!saving['agent.debug.recordPrompt']}
              onclick={() => saveToggle('agent.debug.recordPrompt', !!getVal('agent.debug.recordPrompt'))}
              aria-label="Toggle LLM request recording"
            >
              <span class="toggle-track"><span class="toggle-thumb"></span></span>
              <span class="toggle-label">{getVal('agent.debug.recordPrompt') ? 'Enabled' : 'Disabled'}</span>
            </button>
            {#if feedback['agent.debug.recordPrompt']?.msg}
              <span class="field-feedback" class:ok={feedback['agent.debug.recordPrompt'].ok} class:err={!feedback['agent.debug.recordPrompt'].ok}>
                {feedback['agent.debug.recordPrompt'].msg}
              </span>
            {/if}
          </div>
        </div>
      </div>
    </div>

    <!-- Export/Import -->
    <div class="section">
      <h2 class="section-title">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent)">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
          <polyline points="7 10 12 15 17 10"></polyline>
          <line x1="12" y1="15" x2="12" y2="3"></line>
        </svg>
        Data
      </h2>
      <div class="card settings-card">
        <div class="field-row">
          <div class="field-info">
            <span class="field-label">Export</span>
            <span class="field-hint">Download all data (config, database, secrets, WhatsApp auth, workspace)</span>
          </div>
          <div class="field-control">
            <button class="btn btn-sm" onclick={() => downloadExport()}>Download .tar.gz</button>
          </div>
        </div>
        <div class="field-row">
          <div class="field-info">
            <span class="field-label">Import</span>
            <span class="field-hint">Restore from a previous export. Server restart required after import.</span>
          </div>
          <div class="field-control">
            <input type="file" accept=".tar.gz,.tgz" bind:this={importFileInput} onchange={handleImport} style="display:none" />
            <button class="btn btn-sm" onclick={() => importFileInput?.click()} disabled={importing}>
              {importing ? 'Importing...' : 'Upload .tar.gz'}
            </button>
          </div>
        </div>
        {#if importMsg}
          <div class="field-row">
            <div class="field-info"></div>
            <div class="field-control">
              <span class="field-feedback" class:ok={importMsg.includes('complete')} class:err={!importMsg.includes('complete')}>{importMsg}</span>
            </div>
          </div>
        {/if}
      </div>
    </div>

    <!-- Sandbox -->
    <div class="section">
      <h2 class="section-title">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--orange, #f97316)">
          <rect x="2" y="6" width="20" height="12" rx="2"></rect>
          <path d="M12 6V2"></path>
          <path d="M6 6V4"></path>
          <path d="M18 6V4"></path>
        </svg>
        Sandbox Execution
      </h2>
      <div class="card settings-card">
        <!-- Enable toggle -->
        <div class="field-row">
          <div class="field-info">
            <label class="field-label">Enable Sandbox</label>
            <span class="field-hint">Docker-based isolated code execution. Requires Docker daemon + sandbox image.</span>
          </div>
          <div class="field-control">
            <button class="toggle" class:active={getVal('tools.sandbox.enabled') === true} onclick={() => saveToggle('tools.sandbox.enabled', getVal('tools.sandbox.enabled') === true)}>
              {getVal('tools.sandbox.enabled') ? 'Enabled' : 'Disabled'}
            </button>
            {#if feedback['tools.sandbox.enabled']?.msg}
              <span class="field-feedback" class:ok={feedback['tools.sandbox.enabled'].ok} class:err={!feedback['tools.sandbox.enabled'].ok}>{feedback['tools.sandbox.enabled'].msg}</span>
            {/if}
          </div>
        </div>

        <!-- Status indicator -->
        {#if sandboxStatus}
          <div class="field-row">
            <div class="field-info">
              <label class="field-label">Status</label>
            </div>
            <div class="field-control">
              <span style="color: {sandboxStatus.ready ? 'var(--green, #22c55e)' : 'var(--red, #ef4444)'}; font-weight: 500;">
                {sandboxStatus.ready ? 'Ready' : sandboxStatus.reason || 'Not ready'}
              </span>
            </div>
          </div>
        {/if}

        <!-- Image -->
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="sandbox-image">Docker Image</label>
            <span class="field-hint">Sandbox container image name</span>
          </div>
          <div class="field-control">
            <div class="input-action">
              <input id="sandbox-image" class="input" type="text" value={getVal('tools.sandbox.image') ?? 'kairoclaw-sandbox:full'}
                onblur={(e) => saveField('tools.sandbox.image', (e.target as HTMLInputElement).value)}
                onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
              />
            </div>
            {#if feedback['tools.sandbox.image']?.msg}
              <span class="field-feedback" class:ok={feedback['tools.sandbox.image'].ok} class:err={!feedback['tools.sandbox.image'].ok}>{feedback['tools.sandbox.image'].msg}</span>
            {/if}
          </div>
        </div>

        <!-- Default Network Tier -->
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="sandbox-network">Default Network</label>
            <span class="field-hint">Open = unrestricted, Balanced = allowlisted domains, Locked = no network</span>
          </div>
          <div class="field-control">
            <select id="sandbox-network" class="select-input" value={getVal('tools.sandbox.defaults.network') || 'balanced'}
              onchange={(e) => saveField('tools.sandbox.defaults.network', (e.target as HTMLSelectElement).value)}>
              <option value="open">Open</option>
              <option value="balanced">Balanced</option>
              <option value="locked">Locked</option>
            </select>
            {#if feedback['tools.sandbox.defaults.network']?.msg}
              <span class="field-feedback" class:ok={feedback['tools.sandbox.defaults.network'].ok} class:err={!feedback['tools.sandbox.defaults.network'].ok}>{feedback['tools.sandbox.defaults.network'].msg}</span>
            {/if}
          </div>
        </div>

        <!-- Default Workspace Mode -->
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="sandbox-workspace">Default Workspace</label>
            <span class="field-hint">Read-write = changes persist to host, Read-only = can see but not modify, None = isolated scratch</span>
          </div>
          <div class="field-control">
            <select id="sandbox-workspace" class="select-input" value={getVal('tools.sandbox.defaults.workspace') || 'read-write'}
              onchange={(e) => saveField('tools.sandbox.defaults.workspace', (e.target as HTMLSelectElement).value)}>
              <option value="read-write">Read-write</option>
              <option value="read-only">Read-only</option>
              <option value="none">None (isolated)</option>
            </select>
            {#if feedback['tools.sandbox.defaults.workspace']?.msg}
              <span class="field-feedback" class:ok={feedback['tools.sandbox.defaults.workspace'].ok} class:err={!feedback['tools.sandbox.defaults.workspace'].ok}>{feedback['tools.sandbox.defaults.workspace'].msg}</span>
            {/if}
          </div>
        </div>

        <!-- Default Escalation -->
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="sandbox-escalation">Escalation Policy</label>
            <span class="field-hint">Auto = agent can upgrade freely, Confirm = asks user, Deny = fixed</span>
          </div>
          <div class="field-control">
            <select id="sandbox-escalation" class="select-input" value={getVal('tools.sandbox.defaults.escalation') || 'confirm'}
              onchange={(e) => saveField('tools.sandbox.defaults.escalation', (e.target as HTMLSelectElement).value)}>
              <option value="auto">Auto-grant</option>
              <option value="confirm">Confirm</option>
              <option value="deny">Deny</option>
            </select>
          </div>
        </div>

        <!-- Resource Limits -->
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="sandbox-cpu">CPU Cores</label>
          </div>
          <div class="field-control">
            <input id="sandbox-cpu" class="input input-narrow" type="number" min="0.5" max="16" step="0.5"
              value={getVal('tools.sandbox.defaults.cpu') ?? 1}
              onblur={(e) => saveNumberField('tools.sandbox.defaults.cpu', e)}
              onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
            />
          </div>
        </div>
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="sandbox-memory">Memory (MB)</label>
          </div>
          <div class="field-control">
            <input id="sandbox-memory" class="input input-narrow" type="number" min="128" max="32768" step="128"
              value={getVal('tools.sandbox.defaults.memoryMb') ?? 512}
              onblur={(e) => saveNumberField('tools.sandbox.defaults.memoryMb', e)}
              onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
            />
          </div>
        </div>
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="sandbox-timeout">Command Timeout (sec)</label>
          </div>
          <div class="field-control">
            <input id="sandbox-timeout" class="input input-narrow" type="number" min="10" max="600"
              value={getVal('tools.sandbox.defaults.timeoutSeconds') ?? 120}
              onblur={(e) => saveNumberField('tools.sandbox.defaults.timeoutSeconds', e)}
              onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
            />
          </div>
        </div>
        <div class="field-row">
          <div class="field-info">
            <label class="field-label" for="sandbox-lifetime">Max Lifetime (min)</label>
          </div>
          <div class="field-control">
            <input id="sandbox-lifetime" class="input input-narrow" type="number" min="10" max="1440"
              value={getVal('tools.sandbox.defaults.maxLifetimeMinutes') ?? 240}
              onblur={(e) => saveNumberField('tools.sandbox.defaults.maxLifetimeMinutes', e)}
              onkeydown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
            />
          </div>
        </div>

        <!-- Active Containers -->
        {#if sandboxStatus?.containers && sandboxStatus.containers.length > 0}
          <div class="field-row" style="flex-direction: column; align-items: flex-start; gap: 8px;">
            <div style="display: flex; align-items: center; gap: 8px; width: 100%;">
              <label class="field-label" style="margin: 0;">Active Containers ({sandboxStatus.containers.length})</label>
              <button class="btn-sm btn-danger" onclick={() => handleStopAll()} style="margin-left: auto;">Stop All</button>
            </div>
            <div style="width: 100%; overflow-x: auto;">
              <table style="width: 100%; font-size: 12px; border-collapse: collapse;">
                <thead>
                  <tr style="text-align: left; border-bottom: 1px solid var(--border);">
                    <th style="padding: 4px 8px;">Container</th>
                    <th style="padding: 4px 8px;">User</th>
                    <th style="padding: 4px 8px;">Network</th>
                    <th style="padding: 4px 8px;">Mount</th>
                    <th style="padding: 4px 8px;">Uptime</th>
                    <th style="padding: 4px 8px;"></th>
                  </tr>
                </thead>
                <tbody>
                  {#each sandboxStatus.containers as c}
                    <tr style="border-bottom: 1px solid var(--border-light, var(--border));">
                      <td style="padding: 4px 8px; font-family: monospace;">{c.containerId}</td>
                      <td style="padding: 4px 8px;">{c.userId.slice(0, 8)}...</td>
                      <td style="padding: 4px 8px;">{c.network}</td>
                      <td style="padding: 4px 8px;">{c.workspace}</td>
                      <td style="padding: 4px 8px;">{Math.round(c.uptimeMs / 60000)}m</td>
                      <td style="padding: 4px 8px;">
                        <button class="btn-sm btn-danger" onclick={() => handleStopContainer(c.userId, c.sessionId)}>Stop</button>
                      </td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </div>
        {/if}
      </div>
    </div>

    <!-- Appearance -->
    <div class="section">
      <h2 class="section-title">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent)">
          <circle cx="12" cy="12" r="5"></circle>
          <line x1="12" y1="1" x2="12" y2="3"></line>
          <line x1="12" y1="21" x2="12" y2="23"></line>
          <line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line>
          <line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line>
          <line x1="1" y1="12" x2="3" y2="12"></line>
          <line x1="21" y1="12" x2="23" y2="12"></line>
          <line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line>
          <line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line>
        </svg>
        Appearance
      </h2>
      <div class="card settings-card">
        <div class="field-row">
          <div class="field-info">
            <label class="field-label">Theme</label>
            <span class="field-hint">Choose between dark, light, or match your system preference</span>
          </div>
          <div class="field-control">
            <div class="theme-selector">
              <button
                class="theme-btn" class:active={getTheme() === 'dark'}
                onclick={() => setTheme('dark')}
                aria-label="Dark theme"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>
                </svg>
                Dark
              </button>
              <button
                class="theme-btn" class:active={getTheme() === 'light'}
                onclick={() => setTheme('light')}
                aria-label="Light theme"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="5"></circle>
                  <line x1="12" y1="1" x2="12" y2="3"></line>
                  <line x1="12" y1="21" x2="12" y2="23"></line>
                  <line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line>
                  <line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line>
                  <line x1="1" y1="12" x2="3" y2="12"></line>
                  <line x1="21" y1="12" x2="23" y2="12"></line>
                  <line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line>
                  <line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line>
                </svg>
                Light
              </button>
              <button
                class="theme-btn" class:active={getTheme() === 'system'}
                onclick={() => setTheme('system')}
                aria-label="System theme"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <rect x="2" y="3" width="20" height="14" rx="2" ry="2"></rect>
                  <line x1="8" y1="21" x2="16" y2="21"></line>
                  <line x1="12" y1="17" x2="12" y2="21"></line>
                </svg>
                System
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Account -->
    <div class="section">
      <h2 class="section-title">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--red)">
          <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path>
          <polyline points="16 17 21 12 16 7"></polyline>
          <line x1="21" y1="12" x2="9" y2="12"></line>
        </svg>
        Account
      </h2>
      <div class="card account-card">
        <p class="account-desc">Sign out of this gateway instance.</p>
        <button class="btn btn-danger" onclick={handleLogout}>
          Sign Out
        </button>
      </div>
    </div>
  {/if}
</div>

<style>
  .settings-page {
    max-width: 800px;
  }
  .page-header {
    margin-bottom: 24px;
  }
  .page-title {
    font-size: 24px;
    font-weight: 700;
    margin-bottom: 4px;
    letter-spacing: -0.3px;
  }
  .page-desc {
    color: var(--text-muted);
    font-size: 14px;
  }
  .loading {
    color: var(--text-muted);
    padding: 20px 0;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .section {
    margin-bottom: 32px;
  }
  .section-title {
    font-size: 16px;
    font-weight: 600;
    margin-bottom: 16px;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  /* Settings card with field rows */
  .settings-card {
    padding: 6px 0;
  }
  .field-row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    padding: 14px 22px;
    border-bottom: 1px solid var(--border-subtle);
    transition: background var(--duration) var(--ease);
  }
  .field-row:last-child {
    border-bottom: none;
  }
  .field-row:hover {
    background: var(--bg-wash);
  }
  .field-row.sub-field {
    padding-left: 40px;
    background: var(--bg-raised);
  }
  .field-info {
    flex: 1;
    min-width: 0;
  }
  .field-label {
    font-size: 13px;
    font-weight: 600;
    color: var(--text-primary);
    margin-bottom: 2px;
    display: block;
  }
  .field-hint {
    font-size: 12px;
    color: var(--text-muted);
    line-height: 1.3;
  }
  .field-control {
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 4px;
    min-width: 200px;
  }
  .input-action {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
  }
  .input-action .input {
    flex: 1;
  }
  .input-narrow {
    max-width: 120px;
  }
  .field-spinner {
    display: flex;
    align-items: center;
    flex-shrink: 0;
  }
  .field-feedback {
    font-size: 11px;
    font-weight: 500;
    padding: 2px 8px;
    border-radius: var(--radius-sm);
    animation: fadeIn 0.2s var(--ease);
  }
  .field-feedback.ok {
    color: var(--green);
    background: var(--green-subtle);
  }
  .field-feedback.err {
    color: var(--red);
    background: var(--red-subtle);
  }
  .system-value {
    font-family: var(--font-mono);
    font-size: 12px;
    color: var(--text-secondary);
    word-break: break-all;
  }
  .system-object {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .system-kv {
    line-height: 1.5;
  }
  .system-key {
    color: var(--text-muted);
  }

  /* Toggle button */
  .toggle-btn {
    display: flex;
    align-items: center;
    gap: 10px;
    background: none;
    border: none;
    cursor: pointer;
    padding: 4px 0;
    font-family: var(--font);
    font-size: 13px;
    color: var(--text-secondary);
    transition: color var(--duration) var(--ease);
  }
  .toggle-btn:hover {
    color: var(--text-primary);
  }
  .toggle-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .toggle-track {
    position: relative;
    width: 36px;
    height: 20px;
    background: var(--bg-raised);
    border: 1px solid var(--border);
    border-radius: 10px;
    transition: all var(--duration) var(--ease);
    flex-shrink: 0;
  }
  .toggle-thumb {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 14px;
    height: 14px;
    background: var(--text-muted);
    border-radius: 50%;
    transition: all var(--duration) var(--ease);
  }
  .toggle-btn.active .toggle-track {
    background: var(--accent-subtle);
    border-color: var(--accent);
  }
  .toggle-btn.active .toggle-thumb {
    left: 18px;
    background: var(--accent);
  }
  .toggle-label {
    min-width: 56px;
  }

  /* Collapsible toggle */
  .collapse-toggle {
    display: flex;
    align-items: center;
    gap: 8px;
    background: none;
    border: none;
    cursor: pointer;
    padding: 0;
    margin-bottom: 12px;
    font-family: var(--font);
    color: var(--text-primary);
    transition: color var(--duration) var(--ease);
  }
  .collapse-toggle:hover {
    color: var(--accent);
  }
  .collapse-chevron {
    transition: transform var(--duration) var(--ease);
    flex-shrink: 0;
    color: var(--text-muted);
  }
  .collapse-chevron.open {
    transform: rotate(90deg);
  }

  /* Full config viewer/editor */
  .raw-editor-card {
    padding: 0;
    overflow: hidden;
  }
  .raw-editor-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px 18px;
    border-bottom: 1px solid var(--border-subtle);
  }
  .raw-editor-hint {
    font-size: 12px;
    color: var(--text-muted);
  }
  .raw-editor-pre {
    margin: 0;
    padding: 18px;
    font-family: var(--font-mono);
    font-size: 12px;
    line-height: 1.7;
    color: var(--text-secondary);
    white-space: pre-wrap;
    word-break: break-all;
    max-height: 500px;
    overflow-y: auto;
  }
  .raw-editor-warning {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 18px;
    font-size: 12px;
    color: var(--yellow);
    background: var(--yellow-subtle);
    border-bottom: 1px solid var(--border-subtle);
  }
  .raw-editor-textarea {
    width: 100%;
    padding: 18px;
    background: var(--bg-base);
    color: var(--text-secondary);
    border: none;
    border-bottom: 1px solid var(--border-subtle);
    font-family: var(--font-mono);
    font-size: 12px;
    line-height: 1.7;
    resize: vertical;
    outline: none;
    tab-size: 2;
    box-sizing: border-box;
  }
  .raw-editor-textarea:focus {
    color: var(--text-primary);
    background: rgba(0, 0, 0, 0.2);
  }
  .raw-editor-error {
    padding: 8px 18px;
    font-size: 12px;
    color: var(--red);
    background: var(--red-subtle);
  }
  .raw-editor-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding: 12px 18px;
  }

  /* Theme selector */
  .theme-selector {
    display: flex;
    gap: 4px;
    background: var(--bg-raised);
    border-radius: var(--radius);
    padding: 3px;
  }
  .theme-btn {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 14px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--text-muted);
    font-family: var(--font);
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    transition: all var(--duration) var(--ease);
  }
  .theme-btn:hover {
    color: var(--text-primary);
    background: var(--bg-overlay);
  }
  .theme-btn.active {
    background: var(--accent-subtle);
    color: var(--accent);
    box-shadow: var(--shadow-sm);
  }

  /* Account */
  .account-card {
    padding: 20px 22px;
  }
  .account-desc {
    font-size: 13px;
    color: var(--text-secondary);
    margin-bottom: 12px;
  }

  @media (max-width: 768px) {
    .settings-page { max-width: none; }
    .page-title { font-size: 24px; }
    .page-desc { font-size: 13px; }
    .field-row {
      flex-direction: column;
      align-items: flex-start;
      gap: 8px;
      padding: 12px 16px;
    }
    .field-row.sub-field { padding-left: 16px; }
    .field-control {
      width: 100%;
      align-items: flex-start;
      min-width: 0;
    }
    .theme-selector { flex-wrap: wrap; }
    .raw-editor-textarea { min-height: 200px; }
    .section-title { font-size: 16px; }
  }

  /* Tool Permissions */
  .perm-grid { display: flex; flex-direction: column; gap: 2px; }
  .perm-row {
    display: flex; align-items: center; justify-content: space-between;
    padding: 6px 10px; border-radius: var(--radius);
    background: var(--bg-surface); border: 1px solid var(--border-subtle);
  }
  .perm-tool { display: flex; align-items: center; gap: 8px; }
  .perm-name { font-size: 13px; font-family: var(--font-mono, monospace); }
  .perm-badge { font-size: 10px; padding: 1px 6px; border-radius: 8px; font-weight: 600; }
  .perm-badge.mcp { background: #dbeafe; color: #2563eb; }
  .perm-toggle { min-width: 160px; text-align: right; }
  .input-sm { padding: 3px 8px; font-size: 16px; }
  @media (min-width: 769px) { .input-sm { font-size: 12px; } }
</style>
