# Proposal

## Why

OpenCode is missing from the built-in providers, so a terminal running OpenCode shows no agent and its host falls back to guessing from the foreground process (Terminay showed it as working forever). OpenCode 2 cannot be observed like the other harnesses: one shared `opencode serve --service` daemon owns every session, its TUIs are HTTP clients, and nothing on disk, in its database or in its API links a TUI process to the session it shows.

The only per-terminal evidence is what the TUI writes to its own terminal. OpenCode 2 (and Codex 0.172) emit OSC 7501 program status records, whose child records carry the real session id while a session works or waits on the user. Only the host that owns the PTY sees those bytes, so the library needs a way for that host to hand them over.

## What Changes

- **Terminal hints.** `instance.terminals.attach({ id, pid? })` returns a handle with `osc(code, payload)` and `close()`. The host passes OSC payloads it has already parsed (no raw byte stream, no escape-sequence parser in the core) and the shell pid of the terminal. The core decodes OSC 7501 records and hands them to providers. Hints are consumer events (ADR 0001): nothing is polled.
- **`terminalId` on sessions.** A session bound through a terminal hint carries the host's terminal id.
- **OpenCode provider** (`opencode()`, harness `OpenCode`, included by default). It reads `opencode.db` through the injected SQLite reader for history, titles, models, status and transcripts, and follows the WAL file for changes. A session becomes live when an attached terminal's OSC 7501 child record names it. Its `pid` is the OpenCode TUI on that terminal's tty, found with one-time `tty` and `holders` probes. `blocked` records report `waiting` with the blocked kind.

## Capabilities

### New Capabilities

- `opencode-provider`: observe OpenCode 2 sessions from `opencode.db` and bind live ones to terminals through OSC 7501 hints.

### Modified Capabilities

- `agent-sessions`: the instance accepts terminal hints, and sessions may carry `terminalId`.
- `harness-providers`: providers can subscribe to decoded terminal records.

## Impact

New core module for terminal hints, a new isolated provider, a public export and built-in registration, tests and docs. No new runtime dependencies. SQLite needs Node >= 22.13 or an injected reader; without one OpenCode contributes nothing. Without terminal hints OpenCode serves history only. Codex also emits OSC 7501; wiring the Codex provider to it is a follow-up once its record ids are verified. Not a visual change.
