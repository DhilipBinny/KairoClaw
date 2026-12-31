<script lang="ts">
  import { onMount } from 'svelte';
  import { getUsage } from '$lib/api';
  import UnpricedNotice from '$lib/components/usage/UnpricedNotice.svelte';
  import UsageByPurpose from '$lib/components/usage/UsageByPurpose.svelte';
  import {
    DEFAULT_USAGE_DAYS, USAGE_PERIODS, formatCost, formatTokens, type UsageSummary,
  } from '$lib/components/usage/usage';

  interface ChannelUsage {
    channel: string;
    cost: number;
    requests: number;
  }

  interface UserUsage {
    user_id: string;
    user_name: string;
    input: number;
    output: number;
    cost: number;
    requests: number;
    unpriced: number;
    last_active: string;
    byChannel: ChannelUsage[];
  }

  interface UsageData extends UsageSummary {
    byUser: UserUsage[];
  }

  let usage = $state<UsageData | null>(null);
  let loading = $state(true);
  let loadError = $state(false);
  let days = $state(DEFAULT_USAGE_DAYS);
  let userSortKey: 'cost' | 'requests' | 'last_active' = $state('cost');
  let userSortAsc = $state(false);

  const sortedUsers = $derived.by(() => {
    if (!usage?.byUser) return [];
    const sorted = [...usage.byUser];
    sorted.sort((a, b) => {
      let cmp: number;
      if (userSortKey === 'last_active') {
        cmp = a.last_active.localeCompare(b.last_active);
      } else {
        cmp = (a[userSortKey] as number) - (b[userSortKey] as number);
      }
      return userSortAsc ? cmp : -cmp;
    });
    return sorted;
  });

  let modelSortKey = $state<'cost' | 'requests'>('cost');
  let modelSortAsc = $state(false);

  const sortedModels = $derived.by(() => {
    if (!usage?.byModel) return [];
    const sorted = [...usage.byModel];
    sorted.sort((a, b) => {
      const cmp = (a[modelSortKey] as number) - (b[modelSortKey] as number);
      return modelSortAsc ? cmp : -cmp;
    });
    return sorted;
  });

  function toggleModelSort(key: typeof modelSortKey) {
    if (modelSortKey === key) modelSortAsc = !modelSortAsc;
    else { modelSortKey = key; modelSortAsc = false; }
  }

  function modelSortIndicator(key: string): string {
    if (modelSortKey !== key) return '';
    return modelSortAsc ? ' ▲' : ' ▼';
  }

  const maxDayCost = $derived(
    usage?.byDay?.length ? Math.max(...usage.byDay.map(d => d.cost || 0), 0.01) : 1
  );

  /** Fetch the summary; a quiet refresh keeps the page (and its notices) on screen. */
  async function loadUsage(quiet = false) {
    if (!quiet) loading = true;
    loadError = false;
    try {
      usage = await getUsage(days) as unknown as UsageData;
    } catch {
      usage = null;
      loadError = true;
    } finally {
      loading = false;
    }
  }

  function toggleUserSort(key: typeof userSortKey) {
    if (userSortKey === key) {
      userSortAsc = !userSortAsc;
    } else {
      userSortKey = key;
      userSortAsc = false;
    }
  }

  function sortIndicator(key: string): string {
    if (userSortKey !== key) return '';
    return userSortAsc ? ' ▲' : ' ▼';
  }

  const CHANNEL_LABELS: Record<string, string> = {
    telegram: 'Telegram',
    whatsapp: 'WhatsApp',
    web: 'Web',
    api: 'API',
    cron: 'Cron',
    internal: 'Cron',
  };

  function channelLabel(ch: string): string {
    return CHANNEL_LABELS[ch] || ch;
  }

  function formatDate(iso: string): string {
    try {
      return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    } catch {
      return iso;
    }
  }

  onMount(() => loadUsage());
</script>

<svelte:head>
  <title>Usage - Admin - Kairo</title>
</svelte:head>

<div class="usage-page">
  <div class="usage-header">
    <div>
      <h1 class="page-title">Usage & Costs</h1>
      <p class="page-desc">Track token usage and costs across models and users.</p>
    </div>
    <div class="usage-controls">
      <select class="input period-select" aria-label="Reporting period" bind:value={days} onchange={() => loadUsage()}>
        {#each USAGE_PERIODS as period (period.days)}
          <option value={period.days}>{period.label}</option>
        {/each}
      </select>
    </div>
  </div>

  {#if loading}
    <div class="loading"><span class="spinner"></span> Loading usage data...</div>
  {:else if loadError}
    <div class="empty-state">
      Could not load usage data.
      <button class="btn btn-sm" onclick={() => loadUsage()}>Retry</button>
    </div>
  {:else if usage && usage.totalRequests > 0}
    <UnpricedNotice count={usage.unpricedRequests} canPrice onpriced={() => loadUsage(true)} />

    <!-- Summary cards -->
    <div class="stat-grid">
      <div class="card stat-card stat-cost">
        <div class="stat-icon-wrap" style="background: var(--cost-subtle); color: var(--cost)">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="12" y1="1" x2="12" y2="23"></line>
            <path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"></path>
          </svg>
        </div>
        <div>
          <div class="stat-label">Total Cost</div>
          <div class="stat-value stat-value-cost">{formatCost(usage.totalCost || 0)}</div>
          {#if usage.unpricedRequests > 0}
            <div class="stat-sub">excludes {usage.unpricedRequests.toLocaleString()} unpriced</div>
          {/if}
        </div>
      </div>
      <div class="card stat-card">
        <div class="stat-icon-wrap" style="background: var(--accent-subtle); color: var(--accent)">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="22 12 18 12 15 21 9 3 6 12 2 12"></polyline>
          </svg>
        </div>
        <div>
          <div class="stat-label">Total Requests</div>
          <div class="stat-value">{(usage.totalRequests || 0).toLocaleString()}</div>
        </div>
      </div>
      <div class="card stat-card">
        <div class="stat-icon-wrap" style="background: var(--blue-subtle); color: var(--blue)">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
            <polyline points="17 8 12 3 7 8"></polyline>
            <line x1="12" y1="3" x2="12" y2="15"></line>
          </svg>
        </div>
        <div>
          <div class="stat-label">Input Tokens</div>
          <div class="stat-value">{formatTokens(usage.totalInput || 0)}</div>
          {#if usage.totalCacheRead > 0}
            <div class="stat-sub">{formatTokens(usage.totalCacheRead)} read from cache</div>
          {/if}
        </div>
      </div>
      <div class="card stat-card">
        <div class="stat-icon-wrap" style="background: var(--green-subtle); color: var(--green)">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
            <polyline points="7 10 12 15 17 10"></polyline>
            <line x1="12" y1="15" x2="12" y2="3"></line>
          </svg>
        </div>
        <div>
          <div class="stat-label">Output Tokens</div>
          <div class="stat-value">{formatTokens(usage.totalOutput || 0)}</div>
        </div>
      </div>
    </div>

    <UsageByPurpose rows={usage.byOperation} totalCost={usage.totalCost} />

    <!-- By user -->
    {#if sortedUsers.length > 0}
      <div class="section">
        <h2 class="section-title">Usage by User</h2>
        <div class="card table-card">
          <div class="table-wrapper">
            <table class="data-table">
              <thead>
                <tr>
                  <th>User</th>
                  <th class="sortable" onclick={() => toggleUserSort('requests')}>Requests{sortIndicator('requests')}</th>
                  <th>Input</th>
                  <th>Output</th>
                  <th class="sortable" onclick={() => toggleUserSort('cost')}>Cost{sortIndicator('cost')}</th>
                  <th>Channels</th>
                  <th class="sortable" onclick={() => toggleUserSort('last_active')}>Last Active{sortIndicator('last_active')}</th>
                </tr>
              </thead>
              <tbody>
                {#each sortedUsers as row}
                  <tr>
                    <td class="user-cell">{row.user_name}</td>
                    <td>{row.requests.toLocaleString()}</td>
                    <td>{formatTokens(row.input)}</td>
                    <td>{formatTokens(row.output)}</td>
                    <td class="cost-cell">
                      {formatCost(row.cost)}
                      {#if row.unpriced > 0}<div class="unpriced-note">+{row.unpriced.toLocaleString()} unpriced</div>{/if}
                    </td>
                    <td class="channels-cell">
                      {#if row.byChannel && row.byChannel.length > 0}
                        <div class="channel-chips">
                          {#each row.byChannel as ch}
                            <span class="channel-chip channel-{ch.channel}" title="{formatCost(ch.cost)} ({ch.requests} requests)">
                              {channelLabel(ch.channel)} {formatCost(ch.cost)}
                            </span>
                          {/each}
                        </div>
                      {/if}
                    </td>
                    <td class="date-cell">{formatDate(row.last_active)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    {/if}

    <!-- Daily chart -->
    {#if usage.byDay && usage.byDay.length > 0}
      <div class="section">
        <h2 class="section-title">Daily Usage</h2>
        <div class="card chart-card">
          <div class="daily-chart">
            {#each usage.byDay as day}
              <div class="day-bar" title="{day.date}: {formatCost(day.cost)} ({day.requests} requests)">
                <div
                  class="day-fill"
                  style="height: {Math.max(4, (day.cost / maxDayCost) * 100)}%"
                ></div>
                <div class="day-label">{day.date.slice(5)}</div>
              </div>
            {/each}
          </div>
        </div>
      </div>
    {/if}

    <!-- By model -->
    {#if usage.byModel && usage.byModel.length > 0}
      <div class="section">
        <h2 class="section-title">Usage by Model</h2>
        <div class="card table-card">
          <div class="table-wrapper">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th class="sortable" onclick={() => toggleModelSort('requests')}>Requests{modelSortIndicator('requests')}</th>
                  <th>Input Tokens</th>
                  <th>From Cache</th>
                  <th>Output Tokens</th>
                  <th class="sortable" onclick={() => toggleModelSort('cost')}>Cost{modelSortIndicator('cost')}</th>
                </tr>
              </thead>
              <tbody>
                {#each sortedModels as row}
                  <tr>
                    <td class="model-cell">{row.model}</td>
                    <td>{row.requests.toLocaleString()}</td>
                    <td>{formatTokens(row.input)}</td>
                    <td>{formatTokens(row.cacheRead)}</td>
                    <td>{formatTokens(row.output)}</td>
                    <td class="cost-cell">
                      {#if row.unpriced === row.requests}
                        <span class="no-price">No price</span>
                      {:else}
                        {formatCost(row.cost)}
                        {#if row.unpriced > 0}<div class="unpriced-note">+{row.unpriced.toLocaleString()} unpriced</div>{/if}
                      {/if}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    {/if}
  {:else}
    <div class="empty-state">No usage data available for the selected period.</div>
  {/if}
</div>

<style>
  .usage-page { max-width: 1000px; }
  .usage-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    margin-bottom: 24px;
  }
  .page-title { font-size: 24px; font-weight: 700; margin-bottom: 4px; letter-spacing: -0.3px; }
  .page-desc { color: var(--text-muted); font-size: 14px; }
  .loading, .empty-state {
    color: var(--text-muted); padding: 40px 0; text-align: center;
    display: flex; align-items: center; justify-content: center; gap: 10px;
  }

  .stat-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: 16px; margin-bottom: 32px;
  }
  .stat-card {
    padding: 18px 22px; display: flex; gap: 14px; align-items: flex-start;
    transition: border-color var(--duration) var(--ease);
  }
  .stat-card:hover { border-color: var(--border); }
  .stat-icon-wrap {
    width: 40px; height: 40px; border-radius: 10px;
    display: flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  .stat-label {
    font-size: 11px; font-weight: 600; color: var(--text-muted);
    text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px;
  }
  .stat-value { font-size: 22px; font-weight: 700; }
  .stat-value-cost { color: var(--cost); }
  .stat-sub { font-size: 12px; color: var(--text-muted); margin-top: 2px; }
  .period-select { width: 160px; min-height: 44px; }
  .unpriced-note { font-size: 11px; font-weight: 400; color: var(--yellow); }
  .no-price {
    font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 4px;
    background: var(--yellow-subtle); color: var(--yellow);
  }
  .data-table td, .data-table th { font-variant-numeric: tabular-nums; }

  .section { margin-bottom: 32px; }
  .section-title { font-size: 16px; font-weight: 600; margin-bottom: 16px; }
  .table-card { padding: 0; overflow: hidden; }
  .table-wrapper { overflow-x: auto; }
  .data-table tbody tr:last-child td { border-bottom: none; }

  .sortable {
    cursor: pointer;
    user-select: none;
    white-space: nowrap;
  }
  .sortable:hover { color: var(--text-primary); }

  .model-cell { font-family: var(--font-mono); font-size: 12px; }
  .cost-cell { color: var(--cost); font-weight: 500; }
  .user-cell { font-weight: 500; }
  .date-cell { font-size: 12px; color: var(--text-secondary); white-space: nowrap; }
  .channels-cell { min-width: 120px; }

  .channel-chips {
    display: flex; flex-wrap: wrap; gap: 4px;
  }
  .channel-chip {
    font-size: 10px; font-weight: 600;
    padding: 2px 7px; border-radius: 4px;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
    border: 1px solid transparent;
  }
  .channel-telegram { background: var(--blue-subtle, rgba(59,130,246,0.1)); color: var(--blue, #3b82f6); border-color: var(--blue-subtle, rgba(59,130,246,0.2)); }
  .channel-whatsapp { background: var(--green-subtle, rgba(34,197,94,0.1)); color: var(--green, #22c55e); border-color: var(--green-subtle, rgba(34,197,94,0.2)); }
  .channel-web { background: var(--accent-subtle, rgba(99,102,241,0.1)); color: var(--accent, #6366f1); border-color: var(--accent-subtle, rgba(99,102,241,0.2)); }
  .channel-api { background: var(--accent-subtle, rgba(99,102,241,0.1)); color: var(--accent, #6366f1); border-color: var(--accent-subtle, rgba(99,102,241,0.2)); }
  .channel-cron, .channel-internal { background: var(--yellow-subtle, rgba(234,179,8,0.1)); color: var(--yellow, #eab308); border-color: var(--yellow-subtle, rgba(234,179,8,0.2)); }

  .chart-card { padding: 20px; }
  .daily-chart {
    display: flex; align-items: flex-end; gap: 4px;
    height: 120px; overflow-x: auto; padding-bottom: 22px;
  }
  .day-bar {
    flex: 1; min-width: 20px;
    display: flex; flex-direction: column; align-items: center;
    height: 100%; position: relative;
  }
  .day-fill {
    width: 100%; max-width: 24px;
    background: linear-gradient(180deg, var(--accent), rgba(99, 102, 241, 0.4));
    border-radius: 3px 3px 0 0; margin-top: auto;
    transition: height 0.4s var(--ease);
  }
  .day-fill:hover {
    background: linear-gradient(180deg, var(--accent-hover), rgba(99, 102, 241, 0.6));
  }
  .day-label {
    position: absolute; bottom: -20px;
    font-size: 9px; color: var(--text-muted); white-space: nowrap;
  }

  @media (max-width: 768px) {
    .page-title { font-size: 24px; }
    .page-desc { font-size: 13px; }
    .usage-header { flex-direction: column; gap: 12px; }
    .stat-icon-wrap { width: 36px; height: 36px; }
    .chart-card { padding: 12px; }
    .section-title { font-size: 16px; }
  }
</style>
