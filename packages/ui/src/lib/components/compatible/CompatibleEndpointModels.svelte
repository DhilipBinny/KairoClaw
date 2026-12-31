<script lang="ts">
  import { onMount } from 'svelte';
  import { testCompatibleEndpoint, updateConfig, type CompatibleEndpoint } from '$lib/api';
  import { errorText } from './compatible';

  /** Rows shown before the admin narrows the list with the filter. */
  const VISIBLE_MODELS_MAX = 50;
  const ROLES = { primary: 'default', fallback: 'fallback' } as const;
  type Role = keyof typeof ROLES;

  let { endpoint }: { endpoint: CompatibleEndpoint } = $props();

  let models: string[] = $state([]);
  let loading = $state(true);
  let loadError = $state('');
  let filter = $state('');
  let saving = $state('');
  let message: { text: string; ok: boolean } | null = $state(null);

  const matching = $derived(models.filter(m => m.toLowerCase().includes(filter.trim().toLowerCase())));
  const visible = $derived(matching.slice(0, VISIBLE_MODELS_MAX));

  async function load() {
    loading = true;
    loadError = '';
    try {
      const r = await testCompatibleEndpoint({ baseUrl: endpoint.baseUrl, localNetwork: endpoint.localNetwork ?? false, endpointId: endpoint.id });
      if (r.success) models = r.models ?? [];
      else loadError = r.error ?? 'Could not list models';
    } catch (e) {
      loadError = errorText(e, 'Could not list models');
    } finally {
      loading = false;
    }
  }

  async function assign(model: string, role: Role) {
    const ref = `${endpoint.id}/${model}`;
    saving = `${role}:${model}`;
    message = null;
    try {
      await updateConfig(`model.${role}`, ref);
      message = { text: `${ROLES[role] === 'default' ? 'Default' : 'Fallback'} model set to ${ref}`, ok: true };
    } catch (e) {
      message = { text: errorText(e, 'Failed to save'), ok: false };
    } finally {
      saving = '';
    }
  }

  onMount(load);
</script>

<div class="cm-wrap">
  {#if loading}
    <p class="cm-hint" aria-live="polite">Loading models…</p>
  {:else if loadError}
    <div class="cm-msg cm-error" role="alert">{loadError} <button class="btn btn-sm" onclick={load}>Retry</button></div>
  {:else if models.length === 0}
    <p class="cm-hint">This endpoint lists no models.</p>
  {:else}
    <input class="input cm-filter" placeholder="Filter {models.length} models" bind:value={filter} aria-label="Filter models" />
    <ul class="cm-list">
      {#each visible as model (model)}
        <li class="cm-row">
          <code class="cm-id">{model}</code>
          <span class="cm-actions">
            {#each Object.keys(ROLES) as role}
              <button class="btn btn-xs" onclick={() => assign(model, role as Role)} disabled={!!saving}>
                {saving === `${role}:${model}` ? 'Saving…' : `Set ${ROLES[role as Role]}`}
              </button>
            {/each}
          </span>
        </li>
      {/each}
    </ul>
    {#if matching.length > visible.length}
      <p class="cm-hint">Showing {visible.length} of {matching.length}; type to narrow the list.</p>
    {:else if matching.length === 0}
      <p class="cm-hint">No model matches “{filter}”.</p>
    {/if}
  {/if}
  {#if message}
    <div class="cm-msg" class:cm-success={message.ok} class:cm-error={!message.ok} aria-live="polite">{message.text}</div>
  {/if}
</div>

<style>
  .cm-wrap { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border); }
  .cm-filter { width: 100%; min-height: 44px; }
  .cm-list { list-style: none; padding: 0; margin: 8px 0 0; max-height: 320px; overflow-y: auto; }
  .cm-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 0; flex-wrap: wrap; }
  .cm-id { font-size: 12px; overflow-wrap: anywhere; }
  .cm-actions { display: flex; gap: 6px; }
  .cm-actions .btn { min-height: 44px; }
  .cm-hint { font-size: 12px; color: var(--text-muted); margin-top: 6px; }
  .cm-msg { margin-top: 8px; font-size: 13px; padding: 6px 10px; border-radius: var(--radius); }
  .cm-success { color: var(--green); background: var(--green-subtle); }
  .cm-error { color: var(--red); background: var(--red-subtle); }
</style>
