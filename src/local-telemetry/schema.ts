/** Local-only data contract. No cloud IDs, addresses, locations, rules or raw values. */
export const LOCAL_FORMAT = 'fridge-local/v1';
export const MAX_RECORDS = 16;
export const SOURCE_ID = 'synthetic-playback';
export const UNITS = { temperature: 'C', energyTotal: 'Wh', power: 'W', door: 'state', sabbath: 'state' } as const;
export type Field = keyof typeof UNITS;
export type Quality = 'observed' | 'polled' | 'unsupported' | 'stale' | 'gap';
export type LocalErrorCode = 'invalid-local-record' | 'local-identity-conflict' | 'local-storage-unsafe' |
  'local-spool-busy' | 'local-spool-full' | 'local-spool-io' | 'local-spool-seal' | 'local-spool-unreadable';
export class LocalError extends Error {
  constructor(readonly code: LocalErrorCode) { super(code); }
}
export interface LocalRecord {
  epoch: number;
  seq: number;
  observedAt: string;
  field: Field;
  unit: typeof UNITS[Field];
  quality: Quality;
  value?: number | 'open' | 'closed' | 'on' | 'off';
}
export interface LocalSegment {
  format: typeof LOCAL_FORMAT;
  source: typeof SOURCE_ID;
  ingestedAt: string;
  records: LocalRecord[];
}
export const instant = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s)
  && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const object = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const within = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const index = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const qualities: Quality[] = ['observed', 'polled', 'unsupported', 'stale', 'gap'];
const invalid = (): never => { throw new LocalError('invalid-local-record'); };

export function localRecord(x: unknown): LocalRecord {
  if (!object(x)) return invalid();
  const { epoch, seq, observedAt, field, unit, quality, value } = x;
  if (Object.keys(x).some((k) => !['epoch', 'seq', 'observedAt', 'field', 'unit', 'quality', 'value'].includes(k))
      || !index(epoch) || !index(seq) || !instant(observedAt) || typeof field !== 'string' || !Object.hasOwn(UNITS, field)
      || unit !== UNITS[field as Field] || !qualities.includes(quality as Quality)) return invalid();
  if (quality === 'observed' || quality === 'polled') {
    const good = field === 'temperature' ? within(value, -100, 100)
      : field === 'energyTotal' ? within(value, 0, Number.MAX_SAFE_INTEGER)
      : field === 'power' ? within(value, 0, 100_000)
      : field === 'door' ? value === 'open' || value === 'closed' : value === 'on' || value === 'off';
    if (!good) return invalid();
  } else if (Object.hasOwn(x, 'value')) return invalid();
  return { epoch, seq, observedAt, field: field as Field, unit: unit as LocalRecord['unit'], quality: quality as Quality,
    ...(value === undefined ? {} : { value: value as LocalRecord['value'] }) };
}

/** Validate every slot rather than skipping holes while mapping an array. */
export function denseLocalRecords(rows: readonly unknown[]): LocalRecord[] {
  return Array.from(rows, (value, index) => Object.hasOwn(rows, index) ? localRecord(value) : invalid());
}

export function localSegment(x: unknown): LocalSegment {
  if (!object(x) || Object.keys(x).length !== 4 || x.format !== LOCAL_FORMAT || x.source !== SOURCE_ID
      || !instant(x.ingestedAt) || !Array.isArray(x.records) || x.records.length < 1 || x.records.length > MAX_RECORDS) return invalid();
  return { format: LOCAL_FORMAT, source: SOURCE_ID, ingestedAt: x.ingestedAt, records: denseLocalRecords(x.records) };
}

/** Playback recovery dedupes stable stream identities, not timestamps or payload text. */
export function replayRecords(segments: LocalSegment[]): LocalRecord[] {
  const seen = new Map<string, LocalRecord>();
  for (const segment of segments) for (const row of segment.records) {
    const id = `${row.epoch}:${row.seq}`;
    const prev = seen.get(id);
    if (prev && JSON.stringify(prev) !== JSON.stringify(row)) throw new LocalError('local-identity-conflict');
    seen.set(id, row);
  }
  return [...seen.values()].sort((a, b) => a.epoch - b.epoch || a.seq - b.seq);
}
