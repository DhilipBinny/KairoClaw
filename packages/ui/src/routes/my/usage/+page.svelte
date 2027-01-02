<script lang="ts">
  import { onMount } from 'svelte';
  import { getMyUsage } from '$lib/api';
  import UnpricedNotice from '$lib/components/usage/UnpricedNotice.svelte';
  import UsageByPurpose from '$lib/components/usage/UsageByPurpose.svelte';
  import {
    DEFAULT_USAGE_DAYS, USAGE_PERIODS, formatCost, formatImagesToday, formatTokens, type UsageSummary,
  } from '$lib/components/usage/usage';

  let usage = $state<UsageSummary | null>(null);
  let loading = $state(true);
  let loadError = $state(false);
  let days = $state(DEFAULT_USAGE_DAYS);
  const imagesToday = $derived(formatImagesToday(usage));

  async function loadUsage() {
    loading = true;
    loadError = false;
    try {
      usage = await getMyUsage(days);
    } catch {
      usage = null;
      loadError = true;
    } finally {
      loading = false;
    }
  }

  onMount(loadUsage);
</script>

<svelte:head><title>My Usage - Kairo</title></svelte:head>

<div class="usage-header">
  <div>
    <h1 class="page-title">My Usage</h1>
    <p class="subtitle">Track your token usage and costs.</p>
  </div>
  <select class="input period-select" aria-label="Reporting period" bind:value={days} onchange={loadUsage}>
    {#each USAGE_PERIODS as period (period.days)}
      <option value={period.days}>{period.label}</option>
    {/each}
  </select>
</div>

{#if loading}
  <div class="loading"><span class="spinner"></span> Loading usage data...</div>
{:else if loadError}
  <div class="empty">
    Could not load usage data.
    <button class="btn btn-sm" onclick={loadUsage}>Retry</button>
  </div>
{:else}
  {#if imagesToday}
    <div class="images-today">
      <span class="images-today-value">Images today: {imagesToday} (UTC)</span>
      <span class="images-today-hint">Includes images still being generated. Resets at midnight UTC.</span>
    </div>
  {/if}
  {#if usage && usage.totalRequests > 0}
    <UnpricedNotice count={usage.unpricedRequests} />

    <div class="stats-grid">
      <div class="stat-card">
        <div class="stat-value">{formatCost(usage.totalCost)}</div>
        <div class="stat-label">Estimated Cost</div>
      </div>
      <div class="stat-card">
        <div class="stat-value">{usage.totalRequests.toLocaleString()}</div>
        <div class="stat-label">Requests</div>
      </div>
      <div class="stat-card">
        <div class="stat-value">{formatTokens(usage.totalInput)}</div>
        <div class="stat-label">
          Input Tokens{#if usage.totalCacheRead > 0}&nbsp;· {formatTokens(usage.totalCacheRead)} from cache{/if}
        </div>
      </div>
      <div class="stat-card">
        <div class="stat-value">{formatTokens(usage.totalOutput)}</div>
        <div class="stat-label">Output Tokens</div>
      </div>
    </div>

    <UsageByPurpose rows={usage.byOperation} totalCost={usage.totalCost} />

    {#if usage.byModel.length > 0}
      <h2 class="section-title">By Model</h2>
      <div class="model-table">
        <div class="model-header">
          <span>Model</span><span class="num">Requests</span><span class="num">Input</span>
          <span class="num">Output</span><span class="num">Cost</span>
        </div>
        {#each usage.byModel as row (row.model)}
          <div class="model-row">
            <span class="model-name">{row.model}</span>
            <span class="num">{row.requests.toLocaleString()}</span>
            <span class="num">{formatTokens(row.input)}</span>
            <span class="num">{formatTokens(row.output)}</span>
            <span class="num">{row.unpriced === row.requests ? 'No price' : formatCost(row.cost)}</span>
          </div>
        {/each}
      </div>
    {/if}
  {:else}
    <div class="empty">No usage data available for the selected period.</div>
  {/if}
{/if}

<style>
  .loading, .empty {
    color: var(--text-muted); padding: 40px 0; text-align: center;
    display: flex; align-items: center; justify-content: center; gap: 10px;
  }
  .usage-header {
    display: flex; justify-content: space-between; align-items: flex-start;
    margin-bottom: 20px;
  }
  .page-title { font-size: 24px; font-weight: 700; margin-bottom: 4px; }
  .subtitle { color: var(--text-muted); font-size: 13px; }
  .period-select { width: 160px; min-height: 44px; }
  .stats-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin-bottom: 24px; }
  .stat-card { background: var(--bg-surface); border: 1px solid var(--border-subtle); border-radius: var(--radius); padding: 16px; }
  .stat-value { font-size: 24px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .stat-label { font-size: 11px; color: var(--text-muted); margin-top: 2px; }
  .images-today {
    display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px;
    background: var(--bg-surface); border: 1px solid var(--border-subtle); border-radius: var(--radius);
    padding: 12px 16px; margin-bottom: 16px;
  }
  .images-today-value { font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .images-today-hint { font-size: 11px; color: var(--text-muted); }
  .section-title { font-size: 16px; font-weight: 600; margin-bottom: 12px; }
  .model-table { background: var(--bg-surface); border: 1px solid var(--border-subtle); border-radius: var(--radius); overflow: hidden; }
  .model-header, .model-row { display: grid; grid-template-columns: 2fr 1fr 1fr 1fr 1fr; padding: 8px 14px; font-size: 12px; }
  .model-header { background: var(--bg-raised); font-weight: 600; color: var(--text-secondary); border-bottom: 1px solid var(--border-subtle); }
  .model-row { border-bottom: 1px solid var(--border-subtle); }
  .model-row:last-child { border-bottom: none; }
  .model-name { font-family: var(--font-mono, monospace); font-size: 12px; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }

  @media (max-width: 768px) {
    .usage-header { flex-direction: column; gap: 12px; }
    .stats-grid { grid-template-columns: repeat(2, 1fr); }
    .model-table { overflow-x: auto; scrollbar-width: none; }
    .model-header, .model-row { min-width: 500px; }
  }
</style>
