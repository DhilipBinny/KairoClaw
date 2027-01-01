<script lang="ts">
  import { onMount } from 'svelte';
  import { ApiError, getHealth, login, redeemSetup, testProvider, saveProviderCredentials } from '$lib/api';
  import { generateAdminApiKey } from '$lib/setup-key';
  import { getIsAuthenticated, setUser } from '$lib/stores/auth.svelte';
  import { goto } from '$app/navigation';

  const STEPS = [0, 1, 2, 3, 4];
  const MAX_NAME_LENGTH = 100;

  let step = $state(0);
  let setupExpired = $state(false);
  // Setup sends the setup token and the new permanent key, so it runs only in a
  // secure context: HTTPS, or localhost (e.g. through an SSH tunnel).
  let insecureContext = $state(typeof window !== 'undefined' && !window.isSecureContext);
  const DEFAULT_HTTP_PORT = '80';
  const serverPort = typeof window !== 'undefined' ? (window.location.port || DEFAULT_HTTP_PORT) : DEFAULT_HTTP_PORT;

  // Step 1: setup token + admin name. The token lives only in this component.
  let setupToken = $state('');
  let adminName = $state('Admin');

  // Step 2: permanent key generated in the browser
  let apiKey = $state('');
  let keySaved = $state(false);
  let keyCopied = $state(false);
  let setupError = $state('');
  let setupLoading = $state(false);

  // Step 3: Provider
  let providerKey = $state('');
  let providerLoading = $state(false);
  let providerError = $state('');
  let providerSuccess = $state(false);
  let providerModels = $state<Array<{ id: string; name: string }>>([]);

  onMount(() => {
    insecureContext = !window.isSecureContext;
    getHealth().then((health) => {
      if (health.firstRun) {
        setupExpired = !!health.setupExpired;
      } else {
        goto(getIsAuthenticated() ? '/' : '/login');
      }
    }).catch(() => { /* stay on the page; the setup request reports errors */ });
    return () => { setupToken = ''; apiKey = ''; };
  });

  function continueToKey() {
    if (insecureContext) return;
    if (!apiKey) apiKey = generateAdminApiKey();
    setupError = '';
    step = 2;
  }

  async function copyKey() {
    try {
      await navigator.clipboard.writeText(apiKey);
      keyCopied = true;
    } catch {
      keyCopied = false;
    }
  }

  /**
   * If an earlier attempt committed but its response was lost, the token is
   * spent and the generated key already works: sign in with it instead.
   */
  async function recoverWithSavedKey(): Promise<boolean> {
    try {
      const result = await login(apiKey);
      setUser({ id: result.user.id, name: result.user.name, role: result.user.role });
      return true;
    } catch {
      return false;
    }
  }

  async function handleCreateAdmin() {
    if (insecureContext) return;
    setupError = '';
    setupLoading = true;
    try {
      const result = await redeemSetup({ token: setupToken.trim(), name: adminName.trim(), apiKey });
      setUser({ id: result.user.id, name: result.user.name, role: result.user.role });
      setupToken = '';
      step = 3;
    } catch (e: unknown) {
      const clientError = e instanceof ApiError && (e.status === 400 || e.status === 429);
      if (!clientError && await recoverWithSavedKey()) {
        setupToken = '';
        step = 3;
        return;
      }
      setupError = e instanceof Error ? e.message : 'Setup failed';
    } finally {
      setupLoading = false;
    }
  }

  const ANTHROPIC_OFFICIAL_URL = 'https://api.anthropic.com';

  async function handleTestProvider() {
    providerError = '';
    providerSuccess = false;
    providerLoading = true;
    try {
      // First-run setup always uses the official Anthropic API, so the key is
      // tested and saved for that address only.
      const result = await testProvider({ provider: 'anthropic', apiKey: providerKey, baseUrl: ANTHROPIC_OFFICIAL_URL });
      if (result.success) {
        await saveProviderCredentials('anthropic', { apiKey: providerKey, baseUrl: '' });
        providerModels = result.models || [];
        providerSuccess = true;
      } else {
        providerError = result.error || 'Connection failed';
      }
    } catch (e: unknown) {
      providerError = e instanceof Error ? e.message : 'Test failed';
    } finally {
      providerLoading = false;
    }
  }

  function goToDashboard() {
    goto('/');
  }
</script>

{#snippet insecureNotice()}
  <div class="step-error">
    Setup is disabled on this connection: the setup token and your new admin key would travel unencrypted.
    Open this page over HTTPS, or on the server itself at <code>http://localhost:{serverPort}/setup</code>.
    From another machine, tunnel with <code>ssh -L {serverPort}:localhost:{serverPort} your-server</code> and open that localhost address.
  </div>
{/snippet}

<svelte:head>
  <title>Setup - Kairo</title>
</svelte:head>

<div class="setup-page">
  <div class="setup-bg-mesh"></div>
  <div class="setup-bg-glow"></div>

  <div class="setup-card">
    <!-- Progress dots -->
    <div class="progress-dots">
      {#each STEPS as i}
        <span class="dot" class:active={step === i} class:done={step > i}></span>
      {/each}
    </div>

    <!-- Step 0: Welcome -->
    {#if step === 0}
      <div class="step" >
        <div class="setup-logo">
          <img src="/logo.png" alt="Kairo" class="setup-logo-inner" />
          <div class="setup-logo-glow"></div>
        </div>
        <h1 class="setup-title">Welcome to Kairo</h1>
        <p class="setup-desc">Your personal AI gateway. Let's get you set up in a few quick steps.</p>
        {#if insecureContext}
          {@render insecureNotice()}
        {/if}
        <button class="btn btn-primary setup-btn" onclick={() => { step = 1; }} disabled={insecureContext}>
          Get Started
        </button>
      </div>

    <!-- Step 1: Setup token -->
    {:else if step === 1}
      <div class="step">
        <h2 class="step-title">Create the Admin Account</h2>
        <p class="step-desc">Enter the one-time setup token printed in the server console at startup.</p>
        {#if insecureContext}
          {@render insecureNotice()}
        {/if}
        {#if setupExpired}
          <div class="step-error">This setup token has expired. Restart the server to print a new one.</div>
        {/if}
        <div class="step-field">
          <label class="label" for="setup-token">Setup Token</label>
          <input
            id="setup-token"
            type="password"
            class="input"
            bind:value={setupToken}
            placeholder="agw_setup_..."
            autocomplete="off"
            disabled={insecureContext}
          />
          <p class="step-field-hint">Find it under "FIRST RUN" in the server output:</p>
          <ul class="step-field-hints">
            <li><strong>Docker:</strong> <code>docker logs kairo</code></li>
            <li><strong>Local:</strong> the terminal where you started the server</li>
            <li>It works once and expires after 15 minutes. Restart the server for a new one.</li>
          </ul>
        </div>
        <div class="step-field">
          <label class="label" for="setup-name">Your Name</label>
          <input id="setup-name" type="text" class="input" bind:value={adminName} maxlength={MAX_NAME_LENGTH} autocomplete="name" disabled={insecureContext} />
        </div>
        <button class="btn btn-primary setup-btn" onclick={continueToKey} disabled={insecureContext || !setupToken.trim() || !adminName.trim()}>
          Continue
        </button>
      </div>

    <!-- Step 2: Save the permanent key -->
    {:else if step === 2}
      <div class="step">
        <h2 class="step-title">Save Your API Key</h2>
        <p class="step-desc">This is your permanent admin key. It signs you in from now on and is not shown again.</p>
        {#if insecureContext}
          {@render insecureNotice()}
        {/if}
        <div class="step-field">
          <label class="label" for="setup-key">Admin API Key</label>
          <input id="setup-key" type="text" class="input key-output" value={apiKey} readonly />
          <button class="btn copy-btn" onclick={copyKey}>{keyCopied ? 'Copied' : 'Copy'}</button>
        </div>
        <label class="key-saved">
          <input type="checkbox" bind:checked={keySaved} disabled={setupLoading} />
          I have saved this key somewhere safe
        </label>
        {#if setupError}
          <div class="step-error">{setupError}</div>
        {/if}
        <div class="step-actions">
          <button class="btn" onclick={() => { step = 1; }} disabled={setupLoading}>Back</button>
          <button class="btn btn-primary setup-btn" onclick={handleCreateAdmin} disabled={insecureContext || !keySaved || setupLoading}>
            {setupLoading ? 'Creating...' : 'Create Admin'}
          </button>
        </div>
      </div>

    <!-- Step 3: Provider -->
    {:else if step === 3}
      <div class="step">
        <h2 class="step-title">Connect a Provider</h2>
        <p class="step-desc">Add an API key for your LLM provider. You can configure more providers later in Settings.</p>
        <div class="step-field">
          <label class="label" for="setup-provider">Anthropic API Key</label>
          <input
            id="setup-provider"
            type="password"
            class="input"
            bind:value={providerKey}
            placeholder="sk-ant-..."
            autocomplete="off"
            disabled={providerLoading}
            onkeydown={(e) => { if (e.key === 'Enter') handleTestProvider(); }}
          />
        </div>
        {#if providerError}
          <div class="step-error">{providerError}</div>
        {/if}
        {#if providerSuccess}
          <div class="step-success">
            Connected! {providerModels.length > 0 ? `${providerModels.length} models available.` : ''}
          </div>
        {/if}
        <div class="step-actions">
          <button class="btn" onclick={() => { step = 4; }}>Skip</button>
          {#if providerSuccess}
            <button class="btn btn-primary setup-btn" onclick={() => { step = 4; }}>Continue</button>
          {:else}
            <button class="btn btn-primary setup-btn" onclick={handleTestProvider} disabled={!providerKey.trim() || providerLoading}>
              {providerLoading ? 'Testing...' : 'Test & Save'}
            </button>
          {/if}
        </div>
      </div>

    <!-- Step 4: Done -->
    {:else if step === 4}
      <div class="step">
        <div class="done-check">
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--green)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
            <polyline points="22 4 12 14.01 9 11.01"></polyline>
          </svg>
        </div>
        <h2 class="step-title">You're All Set!</h2>
        <p class="step-desc">Kairo is ready. You can configure channels, tools, and more from the admin dashboard.</p>
        <button class="btn btn-primary setup-btn" onclick={goToDashboard}>
          Go to Dashboard
        </button>
      </div>
    {/if}
  </div>
</div>

<style>
  .setup-page {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 100vh;
    height: 100dvh;
    background: var(--bg-void);
    position: relative;
    overflow: hidden;
  }

  .setup-bg-mesh {
    position: absolute;
    inset: 0;
    background:
      radial-gradient(ellipse 600px 400px at 30% 20%, rgba(99, 102, 241, 0.08) 0%, transparent 70%),
      radial-gradient(ellipse 500px 300px at 70% 80%, rgba(167, 139, 250, 0.06) 0%, transparent 70%),
      radial-gradient(ellipse 400px 400px at 50% 50%, rgba(45, 212, 191, 0.03) 0%, transparent 70%);
    pointer-events: none;
  }
  .setup-bg-glow {
    position: absolute;
    top: 50%; left: 50%;
    transform: translate(-50%, -50%);
    width: 500px; height: 500px;
    background: radial-gradient(circle, rgba(99, 102, 241, 0.06) 0%, transparent 70%);
    pointer-events: none;
    animation: breathe 6s ease-in-out infinite;
  }

  .setup-card {
    width: 100%;
    max-width: 440px;
    padding: 48px 40px 36px;
    text-align: center;
    position: relative;
    z-index: 1;
    animation: fadeInScale 0.5s var(--ease);
  }

  .progress-dots {
    display: flex;
    justify-content: center;
    gap: 8px;
    margin-bottom: 36px;
  }
  .dot {
    width: 8px; height: 8px;
    border-radius: 50%;
    background: var(--border);
    transition: all 0.3s ease;
  }
  .dot.active {
    background: var(--accent);
    box-shadow: 0 0 8px rgba(99, 102, 241, 0.4);
    transform: scale(1.2);
  }
  .dot.done { background: var(--green); }

  .step { animation: fadeIn 0.3s ease; }

  .setup-logo {
    position: relative;
    width: 72px; height: 72px;
    margin: 0 auto 24px;
  }
  .setup-logo-inner {
    width: 72px; height: 72px;
    border-radius: 18px;
    object-fit: cover;
    position: relative; z-index: 1;
    box-shadow: 0 4px 20px rgba(99, 102, 241, 0.3);
  }
  .setup-logo-glow {
    position: absolute; inset: -8px;
    border-radius: 24px;
    background: radial-gradient(circle, rgba(99, 102, 241, 0.25) 0%, transparent 70%);
    animation: breathe 3s ease-in-out infinite;
    z-index: 0;
  }

  .setup-title { font-size: 26px; font-weight: 700; margin-bottom: 8px; letter-spacing: -0.5px; }
  .setup-desc { color: var(--text-muted); font-size: 14px; margin-bottom: 32px; line-height: 1.6; }

  .step-title { font-size: 20px; font-weight: 700; margin-bottom: 8px; }
  .step-desc { color: var(--text-muted); font-size: 14px; margin-bottom: 24px; line-height: 1.6; }
  .step-field { text-align: left; margin-bottom: 20px; }
  .step-field .label { display: block; font-size: 13px; font-weight: 500; margin-bottom: 6px; color: var(--text-secondary); }
  .step-field-hint { font-size: 12px; color: var(--text-muted); margin-top: 10px; line-height: 1.5; }
  .step-field-hints code { font-size: 11px; background: var(--bg-raised); padding: 2px 6px; border-radius: 3px; color: var(--text-primary); }
  .step-field-hints { font-size: 12px; color: var(--text-muted); margin: 6px 0 0; padding-left: 18px; line-height: 1.8; }
  .step-field-hints strong { color: var(--text-secondary); font-weight: 600; }

  .step-error code { font-size: 11px; background: var(--bg-raised); padding: 1px 5px; border-radius: 3px; }
  .step-error {
    padding: 10px 14px;
    background: var(--red-subtle);
    border: 1px solid rgba(244, 63, 94, 0.2);
    border-radius: var(--radius);
    color: var(--red);
    font-size: 13px;
    margin-bottom: 16px;
    text-align: left;
  }
  .step-success {
    padding: 10px 14px;
    background: var(--green-subtle);
    border: 1px solid rgba(52, 211, 153, 0.2);
    border-radius: var(--radius);
    color: var(--green);
    font-size: 13px;
    margin-bottom: 16px;
    text-align: left;
  }

  .setup-btn { width: 100%; padding: 10px; font-size: 14px; font-weight: 600; }
  .step-actions { display: flex; gap: 10px; }
  .step-actions .btn { flex: 1; padding: 10px; font-size: 14px; }

  .done-check { margin-bottom: 20px; }

  .key-output { font-family: var(--font-mono, monospace); font-size: 12px; }
  .copy-btn { margin-top: 8px; width: 100%; }
  .key-saved { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--text-secondary); margin-bottom: 20px; text-align: left; }

  @keyframes fadeIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
  @keyframes fadeInScale { from { opacity: 0; transform: scale(0.96); } to { opacity: 1; transform: scale(1); } }
  @keyframes breathe { 0%, 100% { opacity: 1; transform: translate(-50%, -50%) scale(1); } 50% { opacity: 0.6; transform: translate(-50%, -50%) scale(1.05); } }
  @keyframes gradientShift { 0% { background-position: 0% 50%; } 50% { background-position: 100% 50%; } 100% { background-position: 0% 50%; } }

  @media (max-width: 480px) {
    .setup-card { padding: 28px 18px 24px; margin: 0 12px; }
    .setup-title { font-size: 22px; }
    .step-title { font-size: 18px; }
    .step-actions { flex-direction: column; }
  }
</style>
