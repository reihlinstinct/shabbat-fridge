import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPair, sealJson } from '../src/logcrypt.js';
import { localEnergy } from '../src/local-telemetry/energy.js';
import { playback } from '../src/local-telemetry/playback.js';
import { LOCAL_FORMAT, localRecord, localSegment, replayRecords, SOURCE_ID } from '../src/local-telemetry/schema.js';
import { LOCAL_SEGMENT_BYTES, LocalSpool } from '../src/local-telemetry/spool.js';

const start = '2026-01-01T00:00:00.000Z';
const end = '2026-01-01T00:01:00.000Z';
const row = { epoch: 0, seq: 0, observedAt: start, field: 'energyTotal', unit: 'Wh', quality: 'observed', value: 12345 };
const list = (records: unknown[], ingestedAt = start) => ({ format: LOCAL_FORMAT, source: SOURCE_ID, ingestedAt, records });

describe('offline local telemetry', () => {
  const keys = generateKeyPair();
  let dir: string;
  let spool: LocalSpool;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'local-fridge-fixture-'));
    spool = new LocalSpool(dir, 8 * LOCAL_SEGMENT_BYTES);
  });
  afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

  it('replays bounded synthetic chunks without network, raw values on disk, or visible timestamps', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network'));
    const input = Array.from({ length: 18 }, (_, seq) => ({ ...row, seq, value: row.value + seq }));
    expect(playback(input, end, spool, keys.publicKey)).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();
    const names = readdirSync(dir);
    expect(names).toHaveLength(2);
    for (const name of names) {
      expect(name).toMatch(/^[0-9a-f]{32}\.bin$/);
      const bytes = readFileSync(join(dir, name));
      expect(bytes.length).toBe(LOCAL_SEGMENT_BYTES);
      expect(bytes.includes(Buffer.from('energyTotal'))).toBe(false);
      expect(bytes.includes(Buffer.from(start))).toBe(false);
      expect(lstatSync(join(dir, name)).mode & 0o777).toBe(0o600);
    }
    expect(replayRecords(spool.read(keys.privateKey))).toEqual(input);
  });

  it('strictly validates units, values, timestamps, allowlist and absent measurements before writing', () => {
    const cases: unknown[] = [{ ...row, unit: 'kWh' }, { ...row, value: Infinity }, { ...row, value: -1 },
      { ...row, observedAt: '2026-02-31T00:00:00.000Z' }, { ...row, rawDeviceId: 'fixture-only' },
      { ...row, field: '__proto__' }, { ...row, field: 'sabbath', unit: 'state', value: 'open' },
      { ...row, quality: 'gap', value: 0 }, { ...row, seq: -1 }];
    for (const invalid of cases) expect(() => playback([row, invalid], end, spool, keys.publicKey)).toThrow('invalid-local-record');
    expect(() => spool.append({ ...list([row]), location: 'test' }, keys.publicKey)).toThrow('invalid-local-record');
    expect(readdirSync(dir)).toEqual([]);
    expect(() => localRecord({ ...row, value: undefined, quality: 'stale' })).toThrow('invalid-local-record');
  });

  it('replays duplicates and equal timestamps but rejects conflicting stable IDs', () => {
    const next = { ...row, seq: 1, field: 'door', unit: 'state', value: 'open' };
    const late = { ...next, seq: 2, value: 'closed', observedAt: '2025-12-31T23:59:59.000Z' };
    const reset = { ...row, epoch: 1 };
    playback([next, row], end, spool, keys.publicKey);
    playback([row, late, reset], end, spool, keys.publicKey);
    expect(replayRecords(spool.read(keys.privateKey))).toEqual([row, next, late, reset]);
    playback([{ ...row, value: 1 }], end, spool, keys.publicKey);
    expect(() => replayRecords(spool.read(keys.privateKey))).toThrow('local-identity-conflict');
  });

  it('ignores interrupted partial publication and fails closed on an unreconciled writer lock', () => {
    playback([row], start, spool, keys.publicKey);
    const stub = join(dir, `.${'a'.repeat(32)}.bin.partial`);
    writeFileSync(stub, 'truncated fixture', { mode: 0o600 });
    const lock = join(dir, '.local-telemetry.lock');
    writeFileSync(lock, '', { mode: 0o600 });
    expect(() => playback([row], end, spool, keys.publicKey)).toThrow('local-spool-busy');
    expect(() => spool.read(keys.privateKey)).toThrow('local-spool-busy');
    rmSync(lock); // Simulates explicit offline recovery after proving the writer is stopped.
    expect(replayRecords(new LocalSpool(dir, spool.maxBytes).read(keys.privateKey))).toEqual([row]);
    expect(readFileSync(stub, 'utf8')).toBe('truncated fixture');
  });

  it('halts on quota and prunes only by encrypted ingest time, after validating all records', () => {
    const bounded = new LocalSpool(dir, 2 * LOCAL_SEGMENT_BYTES);
    playback([row], start, bounded, keys.publicKey);
    const first = join(dir, readdirSync(dir)[0]!);
    utimesSync(first, new Date(end), new Date(end));
    playback([{ ...row, seq: 1 }], end, bounded, keys.publicKey);
    expect(() => playback([row], end, bounded, keys.publicKey)).toThrow('local-spool-full');
    expect(() => bounded.prune(generateKeyPair().privateKey, end, 30_000)).toThrow('local-spool-unreadable');
    expect(readdirSync(dir)).toHaveLength(2);
    expect(bounded.prune(keys.privateKey, end, 30_000)).toBe(1);
    expect(replayRecords(bounded.read(keys.privateKey))).toEqual([{ ...row, seq: 1 }]);
  });

  it('rejects the wrong key/context, corrupted bytes, broad modes and symlinks', () => {
    expect(() => spool.append(list([row]), 'invalid')).toThrow('local-spool-seal');
    playback([row], start, spool, keys.publicKey);
    expect(() => spool.read(generateKeyPair().privateKey)).toThrow('local-spool-unreadable');
    const file = join(dir, readdirSync(dir)[0]!);
    const other = sealJson(list([row]), keys.publicKey, 'synthetic-fake-context')[0]!;
    writeFileSync(file, other);
    expect(() => spool.read(keys.privateKey)).toThrow('local-spool-unreadable');
    playback([{ ...row, seq: 2 }], end, spool, keys.publicKey);
    const validFile = join(dir, readdirSync(dir).find((x) => join(dir, x) !== file)!);
    const corrupted = readFileSync(validFile);
    corrupted[corrupted.length - 1] = corrupted[corrupted.length - 1]! ^ 1;
    writeFileSync(validFile, corrupted);
    expect(() => spool.read(keys.privateKey)).toThrow('local-spool-unreadable');
    chmodSync(file, 0o644);
    expect(() => spool.read(keys.privateKey)).toThrow('local-storage-unsafe');
    rmSync(file);
    symlinkSync(validFile, file);
    expect(() => spool.read(keys.privateKey)).toThrow('local-storage-unsafe');
  });

  it('rejects sparse fixture and segment arrays without contaminating the journal', () => {
    const sparse = [row];
    sparse.length = 2;
    expect(() => spool.append(list(sparse), keys.publicKey)).toThrow('invalid-local-record');
    expect(() => playback(sparse, end, spool, keys.publicKey)).toThrow('invalid-local-record');
    expect(readdirSync(dir)).toEqual([]);
    playback([row], start, spool, keys.publicKey);
    expect(replayRecords(spool.read(keys.privateKey))).toEqual([row]);
  });

  it('reads and prunes safely over a lowered quota, while writes still fail closed', () => {
    playback([row], start, spool, keys.publicKey);
    playback([{ ...row, seq: 1 }], end, spool, keys.publicKey);
    const lowered = new LocalSpool(dir, LOCAL_SEGMENT_BYTES);
    expect(() => playback([row], end, lowered, keys.publicKey)).toThrow('local-spool-full');
    expect(lowered.read(keys.privateKey)).toHaveLength(2);
    expect(lowered.prune(keys.privateKey, end, 30_000)).toBe(1);
    expect(lowered.read(keys.privateKey)).toHaveLength(1);
  });

  it('discards late observations instead of creating overlapping Wh intervals', () => {
    const k = (seq: number, minute: string, value: number) => ({ ...row, seq,
      observedAt: `2026-01-01T00:${minute}:00.000Z`, value });
    const records = [k(0, '00', 100), k(1, '20', 120), k(2, '10', 110), k(3, '30', 130)];
    const { intervals } = localEnergy(localSegment(list(records)).records, 25 * 60_000);
    expect(intervals.map(x => x.wh)).toEqual([20, 10]);
    expect(intervals[0]!.to).toBe(intervals[1]!.from);
  });

  it('does not bridge a gap, stale sample, epoch change, rollback, or derive energy from watts', () => {
    const rows = [row, { ...row, seq: 1, value: 12349, observedAt: end },
      { epoch: 0, seq: 2, observedAt: end, field: 'energyTotal', unit: 'Wh', quality: 'gap' },
      { ...row, seq: 3, value: 12352, observedAt: '2026-01-01T01:00:00.000Z' },
      { ...row, seq: 4, field: 'power', unit: 'W', value: 600 },
      { ...row, seq: 5, value: 1, observedAt: '2026-01-01T01:01:00.000Z' },
      { ...row, seq: 6, value: 5, observedAt: '2026-01-01T01:04:00.000Z' },
      { ...row, epoch: 1, seq: 0, value: 50, observedAt: '2026-01-01T01:05:00.000Z' }];
    const result = localEnergy(localSegment(list(rows)).records, 120_000);
    expect(result.breaks).toBe(4);
    expect(result.intervals.map((x) => x.wh)).toEqual([4]);
  });
});
