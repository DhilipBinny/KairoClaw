<script lang="ts">
  /**
   * Model picker for the open chat, in the chat header. Shows the chat's
   * choice or Auto; locked when the administrator fixed the model or this
   * account may not change it, and while a message or reply is in flight.
   * Hidden unless the open chat is confirmed as this account's own.
   */
  import { onMount } from 'svelte';
  import { CHAT_MODEL_AUTO } from '$lib/constants';
  import { isPickerLocked, modelLabel, optionLabels, pickerValue } from '$lib/chat-model';
  import { getIsBusy } from '$lib/stores/chat.svelte';
  import {
    chooseModel,
    destroyModelListeners,
    getModelDraft,
    getModelError,
    getModelPending,
    getModelRevision,
    getModelView,
    initModelListeners,
  } from '$lib/stores/chat-model.svelte';

  let view = $derived(getModelView());
  let pending = $derived(getModelPending());
  let busy = $derived(getIsBusy());
  let error = $derived(getModelError());
  let revision = $derived(getModelRevision());
  let value = $derived(view ? pickerValue(view, getModelDraft(view.sessionKey)) : CHAT_MODEL_AUTO);
  let labels = $derived(optionLabels(view ? view.options.map((o) => o.id) : []));
  let locked = $derived(!view || isPickerLocked(view));
  let title = $derived(
    !view ? ''
      : view.source === 'forced' ? 'The administrator has fixed the model'
      : !view.canChange ? 'Only the owner of this chat can change its model'
      : view.staleOverride ? `${modelLabel(view.staleOverride)} is not available right now; using Auto`
      : !view.started ? 'Model for this new chat, applied with the first message'
      : 'Model for this chat'
  );

  onMount(() => {
    initModelListeners();
    return destroyModelListeners;
  });
</script>

<div class="model-picker">
  {#if view}
    {#key revision}
      <select
        class="input input-sm model-select"
        aria-label="Model for this chat"
        {title}
        {value}
        disabled={locked || pending || busy}
        onchange={(e) => chooseModel((e.currentTarget as HTMLSelectElement).value)}
      >
        {#if view.source === 'forced' && view.forced}
          <option value={view.forced}>{labels.get(view.forced) ?? modelLabel(view.forced)}</option>
        {:else}
          <option value={CHAT_MODEL_AUTO}>Auto</option>
          {#each view.options as option (option.id)}
            <option value={option.id} disabled={!option.available}>
              {labels.get(option.id)}{option.available ? '' : ' (unavailable)'}
            </option>
          {/each}
        {/if}
      </select>
    {/key}
    {#if view.staleOverride}
      <span class="model-note" role="status">{modelLabel(view.staleOverride)} unavailable, using Auto</span>
    {/if}
  {/if}
  {#if error}
    <span class="model-note model-error" role="alert">{error}</span>
  {/if}
</div>

<style>
  .model-picker {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .model-select {
    max-width: 220px;
    padding: 4px 8px;
  }
  .model-note {
    font-size: 12px;
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .model-error {
    color: var(--error);
  }
</style>
