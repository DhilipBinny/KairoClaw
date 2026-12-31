<script lang="ts">
  import { testCompatibleEndpoint, type CompatibleEndpoint, type CompatibleEndpointInput } from '$lib/api';
  import {
    ENDPOINT_ID_MAX, ENDPOINT_NAME_MAX, RESERVED_ENDPOINT_IDS, endpointIdProblem, errorText, suggestEndpointId,
  } from './compatible';

  interface Props {
    /** The endpoint being edited; absent when adding. */
    existing?: CompatibleEndpoint;
    takenIds: string[];
    onsubmit: (input: CompatibleEndpointInput, removeKey: boolean) => Promise<void>;
    oncancel: () => void;
  }
  let { existing, takenIds, onsubmit, oncancel }: Props = $props();

  // Form fields start from the endpoint being edited; later prop changes are not wanted here.
  // svelte-ignore state_referenced_locally
  let name = $state(existing?.name ?? '');
  // svelte-ignore state_referenced_locally
  let id = $state(existing?.id ?? '');
  let idEdited = $state(false);
  // svelte-ignore state_referenced_locally
  let baseUrl = $state(existing?.baseUrl ?? '');
  let apiKey = $state('');
  let removeKey = $state(false);
  // svelte-ignore state_referenced_locally
  let localNetwork = $state(existing?.localNetwork ?? false);

  let busy = $state(false);
  let message: { text: string; ok: boolean } | null = $state(null);

  const addressChanged = $derived(!!existing && baseUrl.trim().replace(/\/+$/, '') !== existing.baseUrl);
  const keptKeyDropped = $derived(!!existing?.hasApiKey && addressChanged && !apiKey.trim());

  function onNameInput() {
    if (!existing && !idEdited) id = suggestEndpointId(name);
  }

  function problem(): string | null {
    if (!name.trim()) return 'Enter a name';
    if (!existing) {
      const idIssue = endpointIdProblem(id, takenIds, RESERVED_ENDPOINT_IDS);
      if (idIssue) return idIssue;
    }
    if (!baseUrl.trim()) return 'Enter the Base URL, such as https://example.com/v1';
    return null;
  }

  async function test() {
    const issue = baseUrl.trim() ? null : 'Enter the Base URL first';
    if (issue) { message = { text: issue, ok: false }; return; }
    busy = true;
    message = null;
    try {
      const r = await testCompatibleEndpoint({
        baseUrl: baseUrl.trim(),
        apiKey: removeKey ? undefined : apiKey.trim() || undefined,
        localNetwork,
        endpointId: removeKey ? undefined : existing?.id,
      });
      message = r.success
        ? { text: `Connected: ${r.models?.length ?? 0} models listed`, ok: true }
        : { text: r.error ?? 'Test failed', ok: false };
    } catch (e) {
      message = { text: errorText(e, 'Test failed'), ok: false };
    } finally {
      busy = false;
    }
  }

  async function submit() {
    const issue = problem();
    if (issue) { message = { text: issue, ok: false }; return; }
    busy = true;
    message = null;
    try {
      await onsubmit({ id, name: name.trim(), baseUrl: baseUrl.trim(), apiKey: apiKey.trim() || undefined, localNetwork }, removeKey);
    } catch (e) {
      message = { text: errorText(e, 'Could not save the endpoint'), ok: false };
    } finally {
      busy = false;
    }
  }
</script>

<form class="ce-form" onsubmit={(e) => { e.preventDefault(); submit(); }}>
  <div class="ce-grid">
    <label class="ce-field">
      <span class="label">Name</span>
      <input class="input" bind:value={name} oninput={onNameInput} maxlength={ENDPOINT_NAME_MAX} placeholder="NVIDIA" />
    </label>
    <label class="ce-field">
      <span class="label">Id (used in model names)</span>
      <input class="input" bind:value={id} oninput={() => (idEdited = true)} maxlength={ENDPOINT_ID_MAX}
        disabled={!!existing} placeholder="nvidia" />
    </label>
    <label class="ce-field ce-wide">
      <span class="label">Base URL</span>
      <input class="input" bind:value={baseUrl} placeholder="https://integrate.api.nvidia.com/v1" autocomplete="off" />
    </label>
    <label class="ce-field ce-wide">
      <span class="label">API key {existing?.hasApiKey ? '(leave empty to keep the saved key)' : '(optional)'}</span>
      <input class="input" type="password" bind:value={apiKey} disabled={removeKey} autocomplete="new-password" />
    </label>
  </div>
  {#if existing?.hasApiKey}
    <label class="ce-check"><input type="checkbox" bind:checked={removeKey} /> Remove the saved key</label>
  {/if}
  <label class="ce-check">
    <input type="checkbox" bind:checked={localNetwork} />
    On my local network (allows private addresses and http://)
  </label>
  {#if keptKeyDropped}
    <p class="ce-hint ce-warn">The saved key is not sent to a new address. Enter the key again if this address needs one.</p>
  {/if}
  {#if !existing}
    <p class="ce-hint">Models from this endpoint appear as <code>{id || 'id'}/model-name</code>. Set their prices on the Models page; calls without a price count as unpriced.</p>
  {/if}
  <div class="ce-actions">
    <button type="submit" class="btn btn-sm btn-primary" disabled={busy}>{busy ? 'Checking…' : existing ? 'Save' : 'Add endpoint'}</button>
    <button type="button" class="btn btn-sm" onclick={test} disabled={busy}>Test</button>
    <button type="button" class="btn btn-sm" onclick={oncancel} disabled={busy}>Cancel</button>
  </div>
  {#if message}
    <div class="ce-msg" class:ce-success={message.ok} class:ce-error={!message.ok} aria-live="polite">{message.text}</div>
  {/if}
</form>

<style>
  .ce-form { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border); }
  .ce-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
  .ce-wide { grid-column: 1 / -1; }
  .ce-field input { width: 100%; min-height: 44px; }
  .ce-check { display: flex; align-items: center; gap: 8px; font-size: 13px; margin-top: 10px; min-height: 44px; }
  .ce-hint { font-size: 12px; color: var(--text-muted); margin-top: 8px; }
  .ce-warn { color: var(--warning); }
  .ce-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
  .ce-actions .btn { min-height: 44px; }
  .ce-msg { margin-top: 8px; font-size: 13px; padding: 6px 10px; border-radius: var(--radius); }
  .ce-success { color: var(--green); background: var(--green-subtle); }
  .ce-error { color: var(--red); background: var(--red-subtle); }
</style>
