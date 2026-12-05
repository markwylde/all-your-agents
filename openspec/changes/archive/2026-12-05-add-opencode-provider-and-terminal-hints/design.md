## Context

The parked research (`docs/research/opencode/research.md`) waited for OpenCode 2 to become the default. It now is (2.4.2 locally). Facts checked against 2.4.2 and its source:

- One daemon, `opencode serve --service`, holds `opencode.db` (WAL). TUIs talk to it over HTTP and never open the database.
- `session_v2` has `id`, `parent_id`, `directory`, `title`, `time_created/updated/busy/idle/archived`, `idle_outcome` (`succeeded|failed|interrupted`) and `model` (JSON `{id, providerID}`). `session_message` (`user`, `assistant`, `idle`, …) and `session_part` (`text`, `tool`, `reasoning`) hold the transcript as JSON.
- Nothing links a TUI to a session: `~/.local/state/opencode/latest/tui/tabs.json` is keyed by cwd, there is no pid column, and the daemon's event feed carries no client identity.
- Each TUI holds `~/.local/share/opencode/log/opencode.log` open and has the terminal as its controlling tty. The daemon holds the same log with no tty.
- With a terminal that answers `ESC]7501;?ST`, the TUI writes `ESC]7501;state=…[:kind=…][:id=…]:app=opencode[:title=<b64>][:msg=<b64>]ST`: one root record (no id) summarising the TUI, plus one child record per open session that is working or blocked, cleared when it goes idle. The root is cleared on exit. (Wire format from `opentui` 0.9.13 and a live capture.)

## Goals / Non-Goals

**Goals:**
- OpenCode sessions appear live, bound to the right process, with status, title, model and transcript.
- A host that owns PTYs can feed terminal evidence in, generically, without the core parsing terminal streams.

**Non-Goals:**
- Talking to the daemon's HTTP API.
- Running OpenCode through the conformance kit's process-file lifecycle.
- Subagents (OpenCode child sessions) and print-mode `opencode run` sessions.
- Wiring Codex to terminal records (follow-up once its ids are verified).
- Answering the 7501 query: that is the terminal's job, done by the host.

## Decisions

### 1. Hosts pass parsed OSC payloads, not raw bytes

`terminals.attach({ id, pid })` → `osc(code, payload)`. The host already parses its terminal stream; piping raw bytes would duplicate VT parsing in the core, cost CPU and memory on every byte of output, and a dropped chunk could lose the one record that names a session. The core only decodes the small OSC 7501 grammar. Alternative considered: `pipe(pid, stream)` of raw output, rejected for the reasons above.

### 2. Core decodes, providers subscribe

The core owns decoding and per-terminal replay state (latest root record, latest record per uncleared child id), and hands records to providers through `ctx.terminals.subscribe`. Providers stay harness-specific; the core stays harness-neutral (it never reads `app`).

### 3. pid by tty, so hosts keep binding by process ancestry

Hosts such as Terminay bind sessions to terminals by the session's pid. The OpenCode provider finds that pid with probes that already exist: `tty(shellPid)`, then `holders(<log file>)`, keeping the holder whose `tty` matches. These run once, when a session is first bound (ADR 0001 allows one-time probes in response to an event). `terminalId` is also set, for hosts that prefer it. If the probes are missing or ambiguous, `pid` is absent and `terminalId` still identifies the terminal.

### 4. Database is the record; terminal records are binding plus a fast overlay

Title, model, cwd, timestamps, turn ends and transcript come from the database. Terminal records decide which sessions are live and where, and overlay `blocked` (never written to the database) and `working` (ahead of the WAL flush).

### 5. Liveness

Live from the first child record that names the session until the terminal's root `clear`, its handle's `close`, or its pid's exit. A child `clear` only means "idle again", so the session stays live, and the core keeps that cleared record in replay state so a provider that starts late can still bind the idle session. A root `clear` drops the children.

### 6. Hints before start are kept

Hosts attach terminals as they open, which can be before `start()` or while it awaits SQLite. Dropping those would lose the one record that named a session, so terminal state accumulates from attach and providers read it when they subscribe. `stop()` forgets everything.

### 7. ADR 0002: no registry for TUIs

OpenCode 2 writes `~/.local/state/opencode/service.json` (the research note's `server.json`), but it registers the one daemon, not TUIs or their sessions (checked on 2.4.2: one object with the `serve --service` pid, version, URL and password). `pty/<id>/service.json` registers its PTY helper, also not a TUI. The database has no client column. So no registry exists to prefer. The database is watched with `heldOpen`, since the daemon keeps it open and appends to the WAL, which macOS FSEvents reports only on held-open watches.

### 8. Hashed ids

OpenCode turns an invalid session id into `ses_` + the first 16 hex chars of its SHA-256. OpenCode's own ids are always valid, so this only matters for imported ids; on a miss the provider hashes the ids of non-archived sessions whose ids are not valid, a bounded set.

### 9. Fixture driver, not the conformance kit

The kit's lifecycle assumes a per-process file names the session. OpenCode has none, so it gets a fixture driver that writes the database and produces the records, used by its provider tests and by hosts' end-to-end tests.

## Risks / Trade-offs

- [An idle session never names itself] → It stays unbound until its first turn. Documented as a limit.
- [tmux swallows OSC 7501 unless passthrough is on] → No binding inside tmux; history still works.
- [Remote sessions over ssh] → Records name ids that are not in the local database, so they are ignored.
- [Schema drift between OpenCode releases] → Queries select named columns and fail closed per row; a failing query is reported as a provider error and the provider keeps watching.
- [Several TUIs share a tty, as with nested shells] → Probe returns several holders, so `pid` is absent rather than guessed. Hosts that bind only by pid will not show it.
- [TUI killed without a root clear while the shell lives] → pid exit closes the session; a stale child record in replay can rebind it only through a new pid probe, which then finds no holder.
- [Sessions a TUI switched away from stay live until it exits] → Documented limit; OpenCode reports no switch.
- [A noisy program] → 4096-byte payload limit and 64 child ids per terminal.

## Migration Plan

Additive. Hosts that never call `terminals.attach` see OpenCode history only.

## Open Questions

None.
