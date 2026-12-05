# opencode-provider Specification

## Purpose

TBD - created by archiving change add-opencode-provider-and-terminal-hints. Update Purpose after archive.

## Requirements

### Requirement: OpenCode database
The `opencode({ dataDir? })` provider (harness `OpenCode`) SHALL read OpenCode 2's SQLite database at `$OPENCODE_DB` when set, otherwise `opencode.db` under `dataDir`, or `opencode` under `$XDG_DATA_HOME` or `~/.local/share`. It SHALL read only through the injected read-only SQLite reader. Without a reader or a database it SHALL contribute no sessions and SHALL NOT throw. It SHALL learn of changes only from held-open file notifications on the database and its `-wal` file, including the database appearing after `start()`. A failing query SHALL be reported as a provider error and SHALL NOT stop the watch.

#### Scenario: No SQLite
- **WHEN** the instance has no SQLite reader
- **THEN** the provider emits nothing and reports no error

#### Scenario: Database created later
- **WHEN** OpenCode first creates its database after the instance started
- **THEN** the provider reads it on that notification without a timer

### Requirement: OpenCode history
`list` SHALL yield one snapshot per root session in `session_v2` (no `parent_id`, not archived), ordered by `time_created`, honouring `since` and `id`. Each SHALL have `id`, `cwd` from `directory`, `title`, `startedAt` from `time_created`, `updatedAt` from `time_updated`, and `model` from `session_v2.model`. `inspect` SHALL yield the session's user and assistant text, tool calls and tool results, and a turn end with outcome `completed`, `failed` or `interrupted` for each `idle` message, in the order OpenCode stored them; with `follow` it SHALL keep yielding new events on database notifications until aborted.

#### Scenario: Transcript
- **WHEN** a session has a user message, an assistant text part and a tool part
- **THEN** `inspect` yields `user`, `assistant`, `tool` and `tool-result` events in that order

### Requirement: OpenCode session binding
An OpenCode session SHALL become live when an attached terminal's child record with `app=opencode`, or a child record on a terminal whose root record has `app=opencode`, names it by `id`. The id SHALL be matched to `session_v2.id` directly, or through OpenCode's `ses_<sha256 hex[:16]>` form for ids that are not 1 to 32 `[A-Za-z0-9_.+-]` characters. A named id not yet in the database SHALL be held and matched again on the next database notification. A session already bound to one terminal SHALL stay bound to it. A bound session SHALL be emitted with `terminalId` set to that terminal. OpenCode SHALL NOT bind a session by working directory, title or timing.

#### Scenario: Session named in a terminal
- **WHEN** terminal `t1` reports `state=working:id=ses_1:app=opencode` and `ses_1` exists in the database
- **THEN** `session:create` fires for `ses_1` with `terminalId: 't1'` and the TUI's pid

#### Scenario: Record ahead of the database
- **WHEN** `t1` names `ses_2` before OpenCode has written it, and then the database changes with `ses_2`
- **THEN** `ses_2` becomes live bound to `t1`

#### Scenario: Idle session never named
- **WHEN** a TUI shows a session that does no work while it is open
- **THEN** the session is not live

### Requirement: OpenCode session pid
A bound session's `pid` SHALL be the OpenCode process whose controlling terminal equals the terminal shell's and that holds OpenCode's log file (`log/opencode.log` beside the database) open, found with one-time `tty` and `holders` probes when the session is first bound. When no single such process is found, `pid` SHALL be absent. A bound pid SHALL be watched for exit; where process watching is unsupported, `revalidate(pid)` SHALL re-check it.

#### Scenario: Two TUIs on one tty
- **WHEN** two OpenCode processes hold the log with the same controlling terminal
- **THEN** the session is bound without a `pid`

### Requirement: OpenCode session close
A bound session SHALL stay live when its child record is cleared. It SHALL close when the terminal's root record is `state=clear`, when the terminal handle closes, or when its pid exits. Sessions a TUI switched away from SHALL stay live until one of those happens.

#### Scenario: Turn ends
- **WHEN** `t1` reports `state=clear:id=ses_1`
- **THEN** `ses_1` stays live and its status becomes `idle` once the database records the turn's end

#### Scenario: TUI exits
- **WHEN** `t1` reports `state=clear` with no `id`
- **THEN** every session bound to `t1` closes

### Requirement: OpenCode status
A live session's status SHALL be `waiting` with `waitingFor` set to the record's `kind` (`permission`, `question` or `auth`, else `input`) while its latest child record is `blocked`; otherwise `running` while `session_v2.time_busy` is later than `time_idle` or its latest child record is `working`; otherwise `idle`. A new user message SHALL be reported as a turn start, tool parts as tool start and finish, and a turn's end from `time_idle` with `idle_outcome` mapped to `completed`, `failed` or `interrupted`. Title and model changes in the database SHALL update the live session.

#### Scenario: Permission asked
- **WHEN** a live session's terminal reports `state=blocked:kind=permission:id=ses_1:app=opencode`
- **THEN** its status is `waiting` with `waitingFor: 'permission'`

#### Scenario: Second turn
- **WHEN** a live session finishes one turn and then a second
- **THEN** each turn's end is reported
