export interface LatencySummary {
  readonly requests: number;
  readonly errors: number;
  readonly errorRate: number;
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly meanMs: number;
  readonly throughputRps: number;
}

export function round(value: number, digits = 2): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Nearest-rank percentile: sorted[ceil(p / 100 * n) - 1].
 */
export function percentile(sortedAscending: readonly number[], p: number): number {
  if (sortedAscending.length === 0) {
    return 0;
  }
  const rank = Math.ceil((p / 100) * sortedAscending.length);
  const index = Math.min(sortedAscending.length - 1, Math.max(0, rank - 1));
  return sortedAscending[index] ?? 0;
}

export function summarizeLatencies(
  samples: readonly number[],
  errors: number,
  totalRequests: number,
  wallMs: number,
): LatencySummary {
  const sorted = [...samples].sort((a, b) => a - b);
  const count = sorted.length;
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  const errorRate = totalRequests === 0 ? 1 : errors / totalRequests;
  return {
    requests: totalRequests,
    errors,
    errorRate: round(errorRate, 6),
    minMs: round(count > 0 ? (sorted[0] ?? 0) : 0),
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
    p99Ms: round(percentile(sorted, 99)),
    maxMs: round(count > 0 ? (sorted[count - 1] ?? 0) : 0),
    meanMs: round(count > 0 ? sum / count : 0),
    throughputRps: round(wallMs > 0 ? totalRequests / (wallMs / 1000) : 0),
  };
}
