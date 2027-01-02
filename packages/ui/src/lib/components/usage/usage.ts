/** Shapes and formatting shared by the admin and personal Usage pages. */

export interface OperationUsage { operation: string; cost: number; requests: number }
export interface ModelUsage {
  model: string; input: number; output: number; cost: number; requests: number;
  cacheRead: number; unpriced: number;
}
export interface DayUsage { date: string; input: number; output: number; cost: number; requests: number }

export interface UsageSummary {
  totalInput: number;
  totalOutput: number;
  totalCost: number;
  totalRequests: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  unpricedRequests: number;
  byOperation: OperationUsage[];
  byModel: ModelUsage[];
  byDay: DayUsage[];
  /** Personal usage only: images charged today (UTC) against the daily limit. Absent from older servers. */
  imagesToday?: ImagesToday;
}

/** Same count the image tool's daily limit enforces, including images still being generated. */
export interface ImagesToday { count: number; limit: number }

/** "3/10" for the daily image line, or null when the server did not send the count. */
export function formatImagesToday(usage: Pick<UsageSummary, 'imagesToday'> | null): string | null {
  const today = usage?.imagesToday;
  return today ? `${today.count.toLocaleString()}/${today.limit.toLocaleString()}` : null;
}

export interface RepricingResult { priced: number; remaining: number; modelsNeedingPrice: string[]; withoutTokens: number }

/** Admin page where model prices are set. */
export const MODEL_PRICES_PATH = '/admin/providers';

export const USAGE_PERIODS = [
  { days: 7, label: 'Last 7 days' },
  { days: 30, label: 'Last 30 days' },
  { days: 90, label: 'Last 90 days' },
] as const;

export const DEFAULT_USAGE_DAYS = 30;

const OPERATIONS: Record<string, { label: string; hint: string }> = {
  chat: { label: 'Chat replies', hint: 'Answering messages, including tool use' },
  subagent: { label: 'Sub-agents', hint: 'Tasks the agent handed to helper agents' },
  memory: { label: 'Memory', hint: 'Saving and tidying what the agent remembers' },
  compaction: { label: 'Context compaction', hint: 'Summarising long conversations to fit the model' },
  routing: { label: 'Model routing', hint: 'Choosing which model answers a message' },
  image: { label: 'Image generation', hint: 'Images made by the image tool' },
};

export function operationLabel(operation: string): string {
  return OPERATIONS[operation]?.label ?? operation;
}

export function operationHint(operation: string): string {
  return OPERATIONS[operation]?.hint ?? '';
}

const CENT_PRECISION_FROM = 1;

/** Dollars: cents from $1 up (with thousands separators), four decimals below. */
export function formatCost(cost: number): string {
  const digits = Math.abs(cost) >= CENT_PRECISION_FROM ? 2 : 4;
  return `$${cost.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return tokens.toString();
}

/** Whole-number percentage of a total; 0 when the total is 0. */
export function sharePercent(part: number, total: number): number {
  return total > 0 ? Math.round((part / total) * 100) : 0;
}
