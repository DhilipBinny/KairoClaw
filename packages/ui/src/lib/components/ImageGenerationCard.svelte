<script lang="ts">
  import { onMount } from 'svelte';
  import {
    getImageGenerationStatus, listImageModels, testImageGeneration, updateConfig,
    type ImageGenerationStatus, type ImageQualityLevel,
  } from '$lib/api';

  const QUALITY_OPTIONS: ImageQualityLevel[] = ['low', 'medium', 'high'];
  const OFF = '';
  const GEMINI_PREFIX = 'gemini/';

  let status: ImageGenerationStatus | null = $state(null);
  let loadError = $state('');
  let loading = $state(true);
  let modelOptions: string[] = $state([]);
  let modelsError = $state('');

  let model = $state(OFF);
  let defaultQuality: ImageQualityLevel = $state('medium');
  let maxQuality: ImageQualityLevel = $state('high');
  let monthlyCapUsd = $state(0);
  let perUserDailyLimit = $state(0);

  let saving = $state(false);
  let testing = $state(false);
  let message: { text: string; ok: boolean } | null = $state(null);

  const keyedProviders = $derived(status?.providers.filter(p => p.hasKey) ?? []);
  const customBaseUrl = $derived(keyedProviders.some(p => p.customBaseUrl && model.startsWith(`${p.id}/`)));
  const geminiModel = $derived(model.startsWith(GEMINI_PREFIX));

  function applyStatus(s: ImageGenerationStatus) {
    status = s;
    model = s.model;
    defaultQuality = s.limits.defaultQuality;
    maxQuality = s.limits.maxQuality;
    monthlyCapUsd = s.limits.monthlyCapUsd;
    perUserDailyLimit = s.limits.perUserDailyLimit;
  }

  async function loadModels(s: ImageGenerationStatus) {
    modelsError = '';
    const lists = await Promise.allSettled(
      s.providers.filter(p => p.hasKey).map(async p => (await listImageModels(p.id)).models.map(m => `${p.id}/${m}`)),
    );
    const found = lists.flatMap(r => (r.status === 'fulfilled' ? r.value : []));
    if (lists.some(r => r.status === 'rejected')) modelsError = 'Could not load the model list from the provider.';
    // Keep the saved model selectable even if the provider list failed or no longer includes it.
    modelOptions = s.model && !found.includes(s.model) ? [s.model, ...found] : found;
  }

  async function load() {
    loading = true;
    loadError = '';
    try {
      const s = await getImageGenerationStatus();
      applyStatus(s);
      await loadModels(s);
    } catch (e) {
      loadError = e instanceof Error ? e.message : 'Failed to load image generation settings';
    } finally {
      loading = false;
    }
  }

  /** True when the new value allows more spending than the old one. */
  function loosens(path: string, next: unknown, prev: unknown): boolean {
    if (path.endsWith('Quality')) return QUALITY_OPTIONS.indexOf(next as ImageQualityLevel) > QUALITY_OPTIONS.indexOf(prev as ImageQualityLevel);
    return Number(next) > Number(prev);
  }

  /**
   * Changed settings in a safe order, so a failed save part-way never leaves a
   * model running with more allowance than intended. Choosing a model turns
   * the tool on at once:
   * - turning it off: the model goes first;
   * - turning it on: all limits go first;
   * - switching models: tighter limits, then the model, then looser limits.
   */
  function changedEntries(): Array<[string, unknown]> {
    if (!status) return [];
    const l = status.limits;
    const limits = ([
      ['tools.imageGeneration.defaultQuality', defaultQuality, l.defaultQuality],
      ['tools.imageGeneration.maxQuality', maxQuality, l.maxQuality],
      ['tools.imageGeneration.monthlyCapUsd', Number(monthlyCapUsd), l.monthlyCapUsd],
      ['tools.imageGeneration.perUserDailyLimit', Number(perUserDailyLimit), l.perUserDailyLimit],
    ] as Array<[string, unknown, unknown]>).filter(([, next, prev]) => next !== prev);
    const modelEntries: Array<[string, unknown, unknown]> = model !== status.model ? [['model.image', model, status.model]] : [];
    const tighter = limits.filter(([path, next, prev]) => !loosens(path, next, prev));
    const looser = limits.filter(([path, next, prev]) => loosens(path, next, prev));
    let ordered: Array<[string, unknown, unknown]>;
    if (model === OFF) ordered = [...modelEntries, ...limits];
    else if (status.model === OFF) ordered = [...limits, ...modelEntries];
    else ordered = [...tighter, ...modelEntries, ...looser];
    return ordered.map(([path, next]) => [path, next]);
  }

  function validationError(): string | null {
    const budget = Number(monthlyCapUsd);
    const daily = Number(perUserDailyLimit);
    if (monthlyCapUsd === null || !Number.isFinite(budget) || budget < 0) return 'Monthly budget must be a number of 0 or more';
    if (perUserDailyLimit === null || !Number.isInteger(daily) || daily < 0) return 'Images per user per day must be a whole number of 0 or more';
    return null;
  }

  async function save() {
    const invalid = validationError();
    if (invalid) {
      message = { text: invalid, ok: false };
      return;
    }
    saving = true;
    message = null;
    try {
      for (const [path, value] of changedEntries()) {
        await updateConfig(path, value);
      }
      message = { text: 'Saved', ok: true };
    } catch (e) {
      message = { text: e instanceof Error ? e.message : 'Failed to save', ok: false };
    } finally {
      // Show what the server actually has, including after a partial save.
      try { applyStatus(await getImageGenerationStatus()); } catch { /* keep the error message above */ }
      saving = false;
    }
  }

  async function test() {
    testing = true;
    message = null;
    try {
      const r = await testImageGeneration(model);
      message = { text: r.message, ok: r.ok };
    } catch (e) {
      message = { text: e instanceof Error ? e.message : 'Test failed', ok: false };
    } finally {
      testing = false;
    }
  }

  onMount(load);
</script>

<div class="card image-gen-card">
  <div class="ig-header">
    <h3 class="ig-title">Image Generation</h3>
    {#if status?.model && keyedProviders.length > 0}
      <span class="ig-badge ig-on">On</span>
    {:else if status?.model}
      <span class="ig-badge">No key</span>
    {:else if status}
      <span class="ig-badge">Off</span>
    {/if}
  </div>

  {#if loading}
    <p class="ig-hint" aria-live="polite">Loading…</p>
  {:else if loadError}
    <div class="ig-msg ig-error" role="alert">
      {loadError}
      <button class="btn btn-sm" onclick={load}>Retry</button>
    </div>
  {:else if status && keyedProviders.length === 0 && !status.model}
    <div class="ig-msg">
      <span class="ig-hint ig-inline">Save an OpenAI or Gemini API key in the provider list below to enable image generation. The same key serves chat and images.</span>
      <button class="btn btn-sm" onclick={load}>Refresh</button>
    </div>
  {:else if status}
    {#if keyedProviders.length === 0}
      <p class="ig-hint ig-warn">No API key is saved for this model's provider, so image generation cannot run. Save the key below, or turn image generation off.</p>
    {/if}
    <div class="ig-grid">
      <label class="ig-field ig-wide">
        <span class="label">Image model</span>
        <select class="input" bind:value={model}>
          <option value={OFF}>Off (no image generation)</option>
          {#each modelOptions as option}
            <option value={option}>{option}</option>
          {/each}
        </select>
      </label>

      <label class="ig-field">
        <span class="label">Default quality</span>
        <select class="input" bind:value={defaultQuality}>
          {#each QUALITY_OPTIONS as q}<option value={q}>{q}</option>{/each}
        </select>
      </label>
      <label class="ig-field">
        <span class="label">Highest quality allowed</span>
        <select class="input" bind:value={maxQuality}>
          {#each QUALITY_OPTIONS as q}<option value={q}>{q}</option>{/each}
        </select>
      </label>
      <label class="ig-field">
        <span class="label">Monthly budget (USD)</span>
        <input class="input" type="number" min="0" step="1" bind:value={monthlyCapUsd} />
      </label>
      <label class="ig-field">
        <span class="label">Images per user per day</span>
        <input class="input" type="number" min="0" step="1" bind:value={perUserDailyLimit} />
      </label>
    </div>

    {#if modelsError}
      <div class="ig-msg">
        <span class="ig-hint ig-warn ig-inline">{modelsError}</span>
        <button class="btn btn-sm" onclick={load}>Retry</button>
      </div>
    {/if}
    {#if geminiModel}
      <p class="ig-hint">Gemini sets resolution by quality: low 1K, medium 2K, high 4K (or the largest the model offers). It returns PNG or JPEG as it chooses, and masks are not supported.</p>
    {/if}
    {#if customBaseUrl}
      <p class="ig-hint ig-warn">This provider uses a custom Base URL. Test only checks that the model is listed, not that the endpoint can generate images.</p>
    {/if}

    <p class="ig-hint">
      This month: <span class="ig-num">${status.spentThisMonthUsd.toFixed(2)}</span> of
      <span class="ig-num">${status.limits.monthlyCapUsd.toFixed(2)}</span> · <span class="ig-num">{status.imagesThisMonth}</span> images.
      Only admins and users with the Power User flag can generate images; change this under Settings → Tool permissions.
    </p>

    <div class="ig-actions">
      <button class="btn btn-sm btn-primary" onclick={save} disabled={saving || changedEntries().length === 0}>
        {saving ? 'Saving…' : 'Save'}
      </button>
      <button class="btn btn-sm" onclick={test} disabled={testing || !model}>
        {testing ? 'Testing…' : 'Test'}
      </button>
    </div>
    {#if message}
      <div class="ig-msg" class:ig-success={message.ok} class:ig-error={!message.ok} aria-live="polite">{message.text}</div>
    {/if}
  {/if}
</div>

<style>
  .image-gen-card {
    padding: 18px 22px;
    margin-bottom: 24px;
  }
  .ig-header {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 12px;
  }
  .ig-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  .ig-badge {
    font-size: 11px;
    padding: 2px 8px;
    border-radius: var(--radius-sm);
    background: var(--bg-raised);
    color: var(--text-muted);
  }
  .ig-on {
    background: var(--green-subtle);
    color: var(--green);
  }
  .ig-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 12px;
  }
  .ig-wide {
    grid-column: 1 / -1;
  }
  .ig-field select,
  .ig-field input {
    width: 100%;
    min-height: 44px;
  }
  .ig-hint {
    font-size: 12px;
    color: var(--text-muted);
    margin-top: 10px;
  }
  .ig-inline {
    margin-top: 0;
  }
  .ig-warn {
    color: var(--warning);
  }
  .ig-num {
    font-variant-numeric: tabular-nums;
  }
  .ig-actions {
    display: flex;
    gap: 8px;
    margin-top: 12px;
  }
  .ig-actions .btn {
    min-height: 44px;
  }
  .ig-msg {
    margin-top: 8px;
    font-size: 13px;
    padding: 6px 10px;
    border-radius: var(--radius);
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .ig-success {
    color: var(--green);
    background: var(--green-subtle);
  }
  .ig-error {
    color: var(--red);
    background: var(--red-subtle);
  }
</style>
