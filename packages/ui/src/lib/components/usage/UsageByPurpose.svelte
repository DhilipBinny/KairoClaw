<script lang="ts">
  import { formatCost, operationHint, operationLabel, sharePercent, type OperationUsage } from './usage';

  interface Props {
    rows: OperationUsage[];
    totalCost: number;
  }

  let { rows, totalCost }: Props = $props();
</script>

{#if rows.length > 0}
  <div class="section">
    <h2 class="section-title">Spending by purpose</h2>
    <div class="card table-card">
      <div class="table-wrapper">
        <table class="data-table">
          <thead>
            <tr><th>Purpose</th><th class="num">Requests</th><th class="num">Cost</th><th class="num">Share</th></tr>
          </thead>
          <tbody>
            {#each rows as row (row.operation)}
              {@const share = sharePercent(row.cost, totalCost)}
              <tr>
                <td>
                  <div class="purpose">{operationLabel(row.operation)}</div>
                  <div class="hint">{operationHint(row.operation)}</div>
                </td>
                <td class="num">{row.requests.toLocaleString()}</td>
                <td class="num cost">{formatCost(row.cost)}</td>
                <td class="num">
                  <div class="share">
                    <div class="share-track"><div class="share-fill" style="width: {share}%"></div></div>
                    <span>{share}%</span>
                  </div>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </div>
  </div>
{/if}

<style>
  .section { margin-bottom: 32px; }
  .section-title { font-size: 16px; font-weight: 600; margin-bottom: 16px; }
  .table-card { padding: 0; overflow: hidden; }
  .table-wrapper { overflow-x: auto; scrollbar-width: none; }
  .data-table tbody tr:last-child td { border-bottom: none; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .purpose { font-weight: 500; }
  .hint { font-size: 12px; color: var(--text-muted); }
  .cost { color: var(--cost); font-weight: 500; }
  .share { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
  .share span { min-width: 36px; }
  .share-track { width: 80px; height: 6px; border-radius: 3px; background: var(--bg-raised); overflow: hidden; }
  .share-fill { height: 100%; background: var(--cost); }
</style>
