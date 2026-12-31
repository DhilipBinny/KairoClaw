<script lang="ts">
  import { onMount } from 'svelte';
  import {
    createCompatibleEndpoint, deleteCompatibleEndpoint, listCompatibleEndpoints, updateCompatibleEndpoint,
    type CompatibleEndpoint, type CompatibleEndpointInput,
  } from '$lib/api';
  import CompatibleEndpointForm from './CompatibleEndpointForm.svelte';
  import CompatibleEndpointModels from './CompatibleEndpointModels.svelte';
  import { errorText } from './compatible';

  let endpoints: CompatibleEndpoint[] = $state([]);
  let max = $state(0);
  let loading = $state(true);
  let loadError = $state('');
  /** 'new' while adding, an endpoint id while editing, null otherwise. */
  let editing: string | null = $state(null);
  let confirmingRemove: string | null = $state(null);
  /** Endpoint whose model list is open. */
  let showingModels: string | null = $state(null);
  let removing = $state(false);
  let message: { text: string; ok: boolean } | null = $state(null);

  const takenIds = $derived(endpoints.map(e => e.id));

  async function load() {
    loading = true;
    loadError = '';
    try {
      const r = await listCompatibleEndpoints();
      endpoints = r.endpoints;
      max = r.max;
    } catch (e) {
      loadError = errorText(e, 'Failed to load OpenAI-compatible endpoints');
    } finally {
      loading = false;
    }
  }

  async function add(input: CompatibleEndpointInput) {
    const r = await createCompatibleEndpoint(input);
    editing = null;
    message = { text: `Added ${r.endpoint.name}: ${r.models.length} models found`, ok: true };
    await load();
  }

  async function update(existing: CompatibleEndpoint, input: CompatibleEndpointInput, removeKey: boolean) {
    const change: Partial<Omit<CompatibleEndpointInput, 'id'>> = {};
    if (input.name !== existing.name) change.name = input.name;
    if (input.baseUrl.replace(/\/+$/, '') !== existing.baseUrl) change.baseUrl = input.baseUrl;
    if (removeKey) change.apiKey = '';
    else if (input.apiKey) {
      // A new key always travels with the address shown, so it is never used anywhere else.
      change.apiKey = input.apiKey;
      change.baseUrl = input.baseUrl;
    }
    if (input.localNetwork !== (existing.localNetwork ?? false)) change.localNetwork = input.localNetwork;
    if (Object.keys(change).length > 0) await updateCompatibleEndpoint(existing.id, change);
    editing = null;
    message = { text: `Saved ${input.name}`, ok: true };
    await load();
  }

  async function remove(endpoint: CompatibleEndpoint) {
    removing = true;
    message = null;
    try {
      await deleteCompatibleEndpoint(endpoint.id);
      message = { text: `Removed ${endpoint.name}`, ok: true };
      await load();
    } catch (e) {
      message = { text: errorText(e, 'Could not remove the endpoint'), ok: false };
    } finally {
      removing = false;
      confirmingRemove = null;
    }
  }

  function startEditing(target: string) {
    editing = target;
    confirmingRemove = null;
    message = null;
  }

  onMount(load);
</script>

<div class="card ce-card">
  <div class="ce-header">
    <h3 class="ce-title">OpenAI-compatible endpoints</h3>
    {#if endpoints.length > 0}<span class="ce-badge">{endpoints.length}</span>{/if}
  </div>
  <p class="ce-hint">Services that speak the OpenAI chat API, such as NVIDIA, OpenRouter, Groq or a self-hosted vLLM server. Each endpoint is a separate provider for chat; image generation does not use them.</p>

  {#if loading}
    <p class="ce-hint" aria-live="polite">Loading…</p>
  {:else if loadError}
    <div class="ce-msg ce-error" role="alert">
      {loadError}
      <button class="btn btn-sm" onclick={load}>Retry</button>
    </div>
  {:else}
    {#if endpoints.length === 0 && editing !== 'new'}
      <p class="ce-empty">No endpoints yet.</p>
    {/if}
    <ul class="ce-list">
      {#each endpoints as endpoint (endpoint.id)}
        <li class="ce-item">
          <div class="ce-row">
            <div class="ce-info">
              <span class="ce-name">{endpoint.name}</span>
              <code class="ce-id">{endpoint.id}/…</code>
              <span class="ce-meta">
                {endpoint.host || 'No address'} · {endpoint.hasApiKey ? 'key saved' : 'no key'} ·
                <span class="ce-num">{endpoint.modelCount}</span> models{endpoint.localNetwork ? ' · local network' : ''}
              </span>
            </div>
            {#if editing !== endpoint.id}
              <div class="ce-row-actions">
                {#if confirmingRemove === endpoint.id}
                  <button class="btn btn-sm btn-danger" onclick={() => remove(endpoint)} disabled={removing}>
                    {removing ? 'Removing…' : 'Confirm remove'}
                  </button>
                  <button class="btn btn-sm" onclick={() => (confirmingRemove = null)} disabled={removing}>Keep</button>
                {:else}
                  <button class="btn btn-sm" onclick={() => (showingModels = showingModels === endpoint.id ? null : endpoint.id)}
                    aria-expanded={showingModels === endpoint.id}>Models</button>
                  <button class="btn btn-sm" onclick={() => startEditing(endpoint.id)}>Edit</button>
                  <button class="btn btn-sm" onclick={() => (confirmingRemove = endpoint.id)}>Remove</button>
                {/if}
              </div>
            {/if}
          </div>
          {#if showingModels === endpoint.id && editing !== endpoint.id}
            <CompatibleEndpointModels {endpoint} />
          {/if}
          {#if editing === endpoint.id}
            <CompatibleEndpointForm existing={endpoint} {takenIds}
              onsubmit={(input, removeKey) => update(endpoint, input, removeKey)} oncancel={() => (editing = null)} />
          {/if}
        </li>
      {/each}
    </ul>

    {#if editing === 'new'}
      <CompatibleEndpointForm {takenIds} onsubmit={add} oncancel={() => (editing = null)} />
    {:else if endpoints.length < max}
      <div class="ce-actions">
        <button class="btn btn-sm btn-primary" onclick={() => startEditing('new')}>Add endpoint</button>
      </div>
    {:else}
      <p class="ce-hint">The limit of {max} endpoints is reached.</p>
    {/if}
    {#if message}
      <div class="ce-msg" class:ce-success={message.ok} class:ce-error={!message.ok} aria-live="polite">{message.text}</div>
    {/if}
  {/if}
</div>

<style>
  .ce-card { padding: 18px 22px; margin-bottom: 24px; }
  .ce-header { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
  .ce-title { font-size: 13px; font-weight: 600; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.5px; }
  .ce-badge { font-size: 11px; padding: 2px 8px; border-radius: var(--radius-sm); background: var(--bg-raised); color: var(--text-muted); }
  .ce-hint { font-size: 12px; color: var(--text-muted); margin-top: 6px; }
  .ce-empty { font-size: 13px; color: var(--text-muted); margin-top: 12px; }
  .ce-list { list-style: none; padding: 0; margin: 12px 0 0; display: flex; flex-direction: column; gap: 8px; }
  .ce-item { border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 12px; }
  .ce-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .ce-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .ce-name { font-weight: 600; font-size: 14px; }
  .ce-id { font-size: 12px; color: var(--text-muted); }
  .ce-meta { font-size: 12px; color: var(--text-muted); overflow-wrap: anywhere; }
  .ce-num { font-variant-numeric: tabular-nums; }
  .ce-row-actions, .ce-actions { display: flex; gap: 8px; flex-wrap: wrap; }
  .ce-actions { margin-top: 12px; }
  .ce-row-actions .btn, .ce-actions .btn { min-height: 44px; }
  .ce-msg { margin-top: 8px; font-size: 13px; padding: 6px 10px; border-radius: var(--radius); display: flex; align-items: center; gap: 8px; }
  .ce-success { color: var(--green); background: var(--green-subtle); }
  .ce-error { color: var(--red); background: var(--red-subtle); }
</style>
