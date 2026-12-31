<script lang="ts">
  import { priceUnpricedUsage } from '$lib/api';
  import { MODEL_PRICES_PATH, type RepricingResult } from './usage';

  interface Props {
    /** Calls in the period recorded without a cost. */
    count: number;
    /** Admins can price past calls at the current rates. */
    canPrice?: boolean;
    /** Called after pricing so the page can reload its totals. */
    onpriced?: () => void;
  }

  let { count, canPrice = false, onpriced }: Props = $props();

  let pricing = $state(false);
  let result: RepricingResult | null = $state(null);
  let error = $state('');

  async function price() {
    pricing = true;
    error = '';
    try {
      result = await priceUnpricedUsage();
      onpriced?.();
    } catch {
      error = 'Could not price these calls. Try again.';
    } finally {
      pricing = false;
    }
  }
</script>

{#if count > 0 || result}
  <div class="notice" role="status" aria-live="polite">
    <div class="notice-text">
      {#if result}
        <strong>{result.priced.toLocaleString()} calls priced</strong> across all periods, at today's rates
        (an estimate for past calls).
        {#if result.modelsNeedingPrice.length}
          Some calls still have no price ({result.modelsNeedingPrice.join(', ')}).
          <a href={MODEL_PRICES_PATH}>Set a price for these models</a>, then try again.
        {/if}
        {#if result.withoutTokens > 0}
          {result.withoutTokens.toLocaleString()} {result.withoutTokens === 1 ? 'call' : 'calls'} can't be priced
          because no token counts were recorded for {result.withoutTokens === 1 ? 'it' : 'them'}.
        {/if}
      {:else}
        <strong>{count.toLocaleString()} {count === 1 ? 'call has' : 'calls have'} no price</strong>, so
        {count === 1 ? 'its' : 'their'} cost is not included in the totals.
        {#if canPrice}
          If their models have a price now, estimate the cost of all unpriced calls from their stored token counts.
        {:else}
          Your administrator can set prices for these models.
        {/if}
      {/if}
      {#if error}<span class="notice-error">{error}</span>{/if}
    </div>
    {#if canPrice && !result}
      <button class="btn btn-sm" onclick={price} disabled={pricing}>
        {pricing ? 'Pricing…' : 'Estimate cost'}
      </button>
    {/if}
  </div>
{/if}

<style>
  .notice {
    display: flex; align-items: center; justify-content: space-between; gap: 16px;
    padding: 12px 16px; margin-bottom: 24px;
    border: 1px solid var(--yellow); border-radius: var(--radius);
    background: var(--yellow-subtle); font-size: 13px; color: var(--text-primary);
  }
  .notice-text a { color: var(--accent); }
  .notice-error { display: block; margin-top: 4px; color: var(--red); }
  .notice .btn { min-height: 44px; flex-shrink: 0; }
  @media (max-width: 768px) {
    .notice { flex-direction: column; align-items: stretch; }
  }
</style>
