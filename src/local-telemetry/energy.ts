import { intervalsOf, type Interval } from '../energyseries.js';
import type { LocalRecord } from './schema.js';

/** Calculate Wh only from contiguous cumulative samples, never from W or gaps. */
export function localEnergy(rows: LocalRecord[], maxGapMs: number): { intervals: Interval[]; breaks: number } {
  if (!Number.isFinite(maxGapMs) || maxGapMs <= 0) throw new RangeError('invalid-local-gap-limit');
  const intervals: Interval[] = [];
  let previous: (LocalRecord & { value: number }) | undefined;
  let epoch: number | undefined;
  let newest = -Infinity;
  let breaks = 0;
  for (const r of rows) {
    if (r.field !== 'energyTotal') continue;
    const at = Date.parse(r.observedAt);
    if (epoch !== undefined && r.epoch < epoch) continue;
    if (r.epoch !== epoch) {
      if (previous) breaks++;
      previous = undefined;
      epoch = r.epoch;
    }
    if (at < newest) continue; // A late sample must not move the baseline backwards.
    if (typeof r.value !== 'number' || (r.quality !== 'observed' && r.quality !== 'polled')) {
      if (previous) breaks++;
      previous = undefined;
      newest = at;
      continue;
    }
    if (at <= newest) continue;
    if (previous) {
      const elapsed = at - Date.parse(previous.observedAt);
      if (elapsed > maxGapMs || r.value < previous.value) breaks++;
      else intervals.push(...intervalsOf([
        { takenAt: previous.observedAt, energy: { totalWh: previous.value } },
        { takenAt: r.observedAt, energy: { totalWh: r.value } },
      ], maxGapMs / 3_600_000).intervals);
    }
    previous = { ...r, value: r.value };
    newest = at;
  }
  // Per-day estimates are intentionally omitted. No midpoint-day attribution.
  return { intervals, breaks };
}
