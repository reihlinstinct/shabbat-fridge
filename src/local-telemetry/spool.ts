import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync,
  opendirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { assemble, chunkFileName, chunkSize, decryptChunk, sealJson } from '../logcrypt.js';
import { instant, LocalError, localSegment, type LocalSegment } from './schema.js';

export const LOCAL_CONTEXT = 'shabbat-fridge/local-telemetry/synthetic/v1';
export const LOCAL_SEGMENT_BYTES = chunkSize();
const committed = /^[0-9a-f]{32}\.bin$/;
const partial = /^\.[0-9a-f]{32}\.bin\.partial$/;
const lockName = '.local-telemetry.lock';
const maxBudget = 32 * 1024 * 1024;
const failure = (e: unknown, then: LocalError['code']): never => { throw e instanceof LocalError ? e : new LocalError(then); };
const errorIs = (e: unknown, code: string): boolean => (e as NodeJS.ErrnoException | undefined)?.code === code;

function privateDirectory(dir: string): void {
  if (!isAbsolute(dir) || realpathSync(dir) !== resolve(dir)) throw new LocalError('local-storage-unsafe');
  const s = lstatSync(dir);
  if (!s.isDirectory() || (s.mode & 0o777) !== 0o700 || s.uid !== process.getuid?.()) throw new LocalError('local-storage-unsafe');
}
function privateFile(s: import('node:fs').Stats): void {
  if (!s.isFile() || (s.mode & 0o777) !== 0o600 || s.uid !== process.getuid?.()) throw new LocalError('local-storage-unsafe');
}
function syncDir(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function inventory(dir: string, limit: number): { files: string[]; bytes: number } {
  const files: string[] = [];
  let bytes = 0;
  let entries = 0;
  const handle = opendirSync(dir);
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      if (++entries > 2049) throw new LocalError('local-spool-full');
      const { name } = entry;
      const s = lstatSync(join(dir, name));
      privateFile(s);
      if (name === lockName) continue;
      if (!committed.test(name) && !partial.test(name)) throw new LocalError('local-storage-unsafe');
      if (committed.test(name)) {
        if (s.size !== LOCAL_SEGMENT_BYTES) throw new LocalError('local-spool-unreadable');
        files.push(name);
      }
      bytes += s.size;
      if (bytes > limit) throw new LocalError('local-spool-full');
    }
  } finally { handle.closeSync(); }
  return { files, bytes };
}

export class LocalSpool {
  constructor(readonly dir: string, readonly maxBytes: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < LOCAL_SEGMENT_BYTES || maxBytes > maxBudget) throw new LocalError('local-storage-unsafe');
  }

  private withLock<T>(op: () => T): T {
    const path = join(this.dir, lockName);
    let fd: number | undefined;
    try {
      privateDirectory(this.dir);
      fd = openSync(path, 'wx', 0o600);
    } catch (e) {
      return failure(e, errorIs(e, 'EEXIST') ? 'local-spool-busy' : 'local-storage-unsafe');
    }
    try { return op(); }
    catch (e) { return failure(e, 'local-spool-io'); }
    finally {
      closeSync(fd);
      try { unlinkSync(path); } catch { throw new LocalError('local-spool-io'); }
    }
  }

  append(input: unknown, publicKey: string): void {
    const segment = localSegment(input);
    let chunks: Buffer[];
    try { chunks = sealJson(segment, publicKey, LOCAL_CONTEXT); }
    catch (e) { return failure(e, 'local-spool-seal'); }
    if (chunks.length !== 1 || !chunks[0]) throw new LocalError('local-spool-seal');
    const bytes = chunks[0];
    this.withLock(() => {
      const current = inventory(this.dir, this.maxBytes);
      if (current.bytes + bytes.length > this.maxBytes) throw new LocalError('local-spool-full');
      const name = chunkFileName();
      const tmpName = join(this.dir, `.${name}.partial`);
      const dest = join(this.dir, name);
      const f = openSync(tmpName, 'wx', 0o600);
      try {
        try { writeFileSync(f, bytes); fsyncSync(f); } finally { closeSync(f); }
        // Atomic no-overwrite publication. The temporary link is never read.
        linkSync(tmpName, dest);
        syncDir(this.dir);
      } finally {
        unlinkSync(tmpName);
        syncDir(this.dir);
      }
    });
  }

  private readOne(name: string, privateKey: string): LocalSegment {
    try {
      const fd = openSync(join(this.dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const b = Buffer.alloc(LOCAL_SEGMENT_BYTES);
      try {
        const s = fstatSync(fd);
        privateFile(s);
        if (s.size !== b.length) throw new LocalError('local-spool-unreadable');
        let n = 0;
        while (n < b.length) {
          const got = readSync(fd, b, n, b.length - n, null);
          if (!got) throw new LocalError('local-spool-unreadable');
          n += got;
        }
      } finally { closeSync(fd); }
      const compressed = assemble([decryptChunk(b, privateKey, LOCAL_CONTEXT)]);
      const plain = gunzipSync(compressed, { maxOutputLength: 64 * 1024 });
      return localSegment(JSON.parse(plain.toString('utf8')));
    } catch { throw new LocalError('local-spool-unreadable'); }
  }

  /** The durable journal is the checkpoint: replay committed segments, then dedupe by stream ID. */
  read(privateKey: string): LocalSegment[] {
    return this.withLock(() => inventory(this.dir, this.maxBytes).files.map((name) => this.readOne(name, privateKey)));
  }

  /** Age uses authenticated ingestion time, not mtime or filename. Validate all files before removing any. */
  prune(privateKey: string, now: string, retentionMs: number): number {
    if (!instant(now) || !Number.isSafeInteger(retentionMs) || retentionMs < 1) throw new LocalError('invalid-local-record');
    const cutoff = Date.parse(now) - retentionMs;
    return this.withLock(() => {
      const expired = inventory(this.dir, this.maxBytes).files.filter((name) => Date.parse(this.readOne(name, privateKey).ingestedAt) < cutoff);
      for (const name of expired) unlinkSync(join(this.dir, name));
      if (expired.length) syncDir(this.dir);
      return expired.length;
    });
  }
}
