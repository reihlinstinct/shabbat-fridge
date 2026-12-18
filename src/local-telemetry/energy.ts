import { intervalsOf, type Interval } from '../energyseries.js';
import type { LocalRecord } from './schema.js';

/** Calculate Wh only from contiguous cumulative samples, never from W or gaps. */
export function localEnergy(rows: LocalRecord[], maxGapMs: number): { intervals: Interval[]; breaks: number } {
  if (!Number.isFinite(maxGapMs) || maxGapMs <= 0) throw new RangeError('invalid-local-gap-limit');
  const intervals: Interval[] = [];
  let previous: LocalRecord | undefined;
  let breaks = 0;
  for (const r of rows) {
    if (r.field !== 'energyTotal') continue;
    if (typeof r.value !== 'number' || (r.quality !== 'observed' && r.quality !== 'polled')) {
      if (previous) breaks++;
      previous = undefined;
      continue;
    }
    if (previous) {
      const elapsed = Date.parse(r.observedAt) - Date.parse(previous.observedAt);
      if (previous.epoch !== r.epoch || elapsed <= 0 || elapsed > maxGapMs || r.value < (previous.value as number)) breaks++;
      else intervals.push(...intervalsOf([
        { takenAt: previous.observedAt, energy: { totalWh: previous.value as number } },
        { takenAt: r.observedAt, energy: { totalWh: r.value } },
      ], maxGapMs / 3_600_000).intervals);
    }
    previous = r;
  }
  // Per-day estimates are intentionally omitted. No midpoint-day attribution.
  return { intervals, breaks };
}
