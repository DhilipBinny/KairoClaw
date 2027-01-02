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
  /** The tier was asked for inline (`@opus`), not chosen by routing rules. */
  explicit: boolean;
}

export class RoutingTierMemory {
  private readonly entries = new Map<string, Entry>();
  /** Bumped by `clearAll`, so a turn that started before it cannot store its tier after it. */
  private currentGeneration = 0;

  constructor(
    private readonly maxEntries = ROUTING_TIER_MEMORY_MAX,
    private readonly ttlMs = ROUTING_TIER_MEMORY_TTL_MS,
  ) {}

  /** Stamp to pass to `set` from a turn, taken before the turn's routing. */
  get generation(): number {
    return this.currentGeneration;
  }

  /**
   * Tier of the session's last completed turn, if recent enough. A tier asked
   * for inline is only returned when `allowExplicit` (the sender may choose a
   * model now), so it never carries on for someone who may not choose one.
   */
  get(key: string, now = Date.now(), opts: { allowExplicit?: boolean } = {}): RoutingTier | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (now - entry.at > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    if (entry.explicit && opts.allowExplicit === false) return undefined;
    return entry.tier;
  }

  /** Whether the session's remembered tier was asked for inline (see `set`). */
  isExplicit(key: string): boolean {
    return this.entries.get(key)?.explicit ?? false;
  }

  /**
   * Remember a completed turn's tier. A forced model is never a task tier, so
   * it clears the entry. A turn stamped with an older `generation` (it started
   * before `clearAll`) stores nothing.
   */
  set(key: string, tier: RoutingTier, now = Date.now(), opts: { explicit?: boolean; generation?: number } = {}): void {
    if (opts.generation !== undefined && opts.generation !== this.currentGeneration) return;
    this.entries.delete(key);
    if (tier === 'forced') return;
    this.entries.set(key, { tier, at: now, explicit: !!opts.explicit });
    if (this.entries.size > this.maxEntries) {
      // Maps iterate in insertion order and set() re-inserts, so the first key is the stalest.
      this.entries.delete(this.entries.keys().next().value!);
    }
  }

  /** Forget a session's tier (conversation reset, or a turn that was not routed). */
  clear(key: string): void {
    this.entries.delete(key);
  }

  /** Forget every session's tier (who may choose a model changed, so an earlier explicit tier must not carry on). */
  clearAll(): void {
    this.entries.clear();
    this.currentGeneration += 1;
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
