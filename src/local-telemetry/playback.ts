import { instant, LocalError, LOCAL_FORMAT, denseLocalRecords, localSegment, MAX_RECORDS, SOURCE_ID, type LocalRecord } from './schema.js';
import type { LocalSpool } from './spool.js';

/** Synthetic fixture transport only. No timers, networking, credentials or device methods. */
export function playback(fixture: readonly unknown[], ingestedAt: string, dest: Pick<LocalSpool, 'append'>, fixturePublicKey: string): number {
  if (fixture.length > 2048 || !instant(ingestedAt)) throw new LocalError('invalid-local-record');
  const validated: LocalRecord[] = denseLocalRecords(fixture);
  let segments = 0;
  for (let i = 0; i < validated.length; i += MAX_RECORDS) {
    const segment = localSegment({ format: LOCAL_FORMAT, source: SOURCE_ID, ingestedAt, records: validated.slice(i, i + MAX_RECORDS) });
    dest.append(segment, fixturePublicKey);
    segments++;
  }
  return segments;
}
