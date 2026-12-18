# Local refrigerator telemetry: synthetic playback only

This code is an offline prototype. It cannot discover a refrigerator, start a service, connect to Home Assistant or SmartThings, run any actuator, or replace the cloud collector. The existing SmartThings routines and schedules remain unchanged. Do not supply real telemetry or install, pair, or enable anything using these instructions.

## Setup and checks

With Node 22, install the repository's locked dependencies in the normal development environment, then run:

```sh
npm ci
npm run typecheck
npm test -- test/local-telemetry.test.ts
```

The fixture harness uses temporary owner-only directories and a generated test keypair. No appliance, account, credential, remote endpoint, local network, or background process is needed. There is no persistent service or CLI in this change. Existing CI already runs the same type checker and test suite. The code only consumes synthetic input arrays and writes to an explicitly supplied private directory.

## Fields and limits

- `fridge-local/v1` is independent of the cloud schema and archive. Never import existing cloud records into this spool or claim historical coverage. No location, network address, device ID, rule inventory, raw payload, or private context is accepted. The only source name is `synthetic-playback`.
- Each event has an opaque stream epoch and sequence, UTC observation time, allowlisted field/unit, and one of observed, polled, unsupported, stale or gap. Ingestion time lives in the encrypted segment. Unsupported, stale and gap markers have no value. Door snapshots are not door event counts, and there is no inference that Sabbath mode is on or off when it is unavailable.
- Energy intervals use a cumulative Wh counter only, with an explicit maximum gap. Missing readings, resets, source epoch changes and long gaps break intervals. Older observations in the same epoch and records from older epochs do not replace the active baseline. `W` is power, not energy, and `kWh` must be normalized by a future validated adapter. No per-day totals, midnight attribution, interpolation, or reporting is enabled.
- A segment contains at most 16 events and fits one fixed-size encrypted chunk under its own domain/context. The writer needs only a fixture recipient public key. Read/retention needs the matching private key. On any future host, keep that key outside the writer's accessible files and grant a separate approved local maintenance path. Encryption protects content, not the existence, count or filesystem timestamps of files. A public-key envelope does not defend against another process that can write to the same spool; protect the directory and user account.
- The spool has a byte budget and refuses further appends at quota. Include leftover partial files in the budget. Read and prune can recover a spool above its configured write quota, within a separate 32 MiB hard safety ceiling. Explicit offline retention takes an agreed age and reads authenticated ingestion time, never the file name or mtime. It will not delete anything if a committed segment cannot first be decoded and validated. No automatic retention timer is added; a future live pilot needs one or an equivalent maintenance plan and approved retention before collecting.

## Crash recovery and rollback

The writer syncs the encrypted temporary file, publishes it under an opaque name without replacing any existing file, then syncs the directory. The committed journal is the checkpoint. After a restart, replay complete segments to rebuild state; exact replays collapse by epoch and sequence. Conflicting entries with the same identity fail closed. Partial files are never read, and a retained writer lock blocks all operations rather than guessing that the writer is gone. After confirming all processes are stopped, an operator may clear the stale lock from this dedicated synthetic spool. Check the committed journal before replaying; an unacknowledged append may already have committed. Remove leftover partial files only while all processes are stopped, and never delete the encrypted committed files as part of recovery. Do not attempt recovery on a shared directory or remotely mounted filesystem.

To roll back this prototype, stop running the local test command and remove its synthetic fixture workspace if left behind. No cloud collector variable, gap-filler, watchdog, OAuth session, appliance, or routine needs restoration because none was changed. Any real host or retention setup, transport adapter, pairing, live read-only pilot, health cutover, or control needs a separate review and approval. No cloud fallback or automatic restart is included.
