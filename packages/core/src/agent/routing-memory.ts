/**
 * The tier each session's last completed turn was routed to, so a short
 * continuation ("yes", "go ahead") can stay on the same tier.
 *
 * In memory only: a restart forgets it, and the next continuation falls back
 * to the normal rules. Bounded by count and age.
 */
import type { RoutingTier } from './router.js';
import { ROUTING_TIER_MEMORY_MAX, ROUTING_TIER_MEMORY_TTL_MS } from '../constants.js';

interface Entry {
  tier: RoutingTier;
  at: number;
}

export class RoutingTierMemory {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly maxEntries = ROUTING_TIER_MEMORY_MAX,
    private readonly ttlMs = ROUTING_TIER_MEMORY_TTL_MS,
  ) {}

  /** Tier of the session's last completed turn, if recent enough. */
  get(key: string, now = Date.now()): RoutingTier | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (now - entry.at > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.tier;
  }

  /** Remember a completed turn's tier. A forced model is never a task tier, so it clears the entry. */
  set(key: string, tier: RoutingTier, now = Date.now()): void {
    this.entries.delete(key);
    if (tier === 'forced') return;
    this.entries.set(key, { tier, at: now });
    if (this.entries.size > this.maxEntries) {
      // Maps iterate in insertion order and set() re-inserts, so the first key is the stalest.
      this.entries.delete(this.entries.keys().next().value!);
    }
  }

  /** Forget a session's tier (conversation reset, or a turn that was not routed). */
  clear(key: string): void {
    this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
  }
}

/** Key by tenant and session so tiers never leak across tenants or chats. */
export function routingMemoryKey(tenantId: string, sessionId: string): string {
  return `${tenantId}:${sessionId}`;
}

/** Process-wide instance used by the agent loop. */
export const routingTierMemory = new RoutingTierMemory();
