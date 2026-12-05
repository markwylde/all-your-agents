# harness-providers Specification

## Purpose

Defines the contract a harness provider implements, so every coding-agent CLI can plug into the same session API without leaking its filesystem layout into the core.

## Requirements

### Requirement: Provider contract
A provider SHALL declare an `id` and a `harness` name, and SHALL implement `watch(ctx)`, which returns an unwatch function or a promise of one. It MAY implement `list(ctx)`, yielding historical session snapshots, and `inspect(ctx, id)`, yielding normalized session events. The core SHALL treat a missing `list` or `inspect` as "no history" rather than as an error.

#### Scenario: Watch-only provider
- **WHEN** a provider implements only `watch`
- **THEN** its live sessions appear in events and `running()`, `sessions()` returns only those live sessions for it, and `transcript()` yields nothing

### Requirement: Providers report facts, the core derives events
A provider SHALL report live state through `ctx.emit` using the session verbs. The core SHALL deduplicate repeated status and metadata, enforce per-id ordering, maintain the live set, and set the `catchUp` flag. Providers SHALL NOT decide `catchUp`.

#### Scenario: Provider repeats a status
- **WHEN** a provider emits `session:status` with an unchanged status
- **THEN** consumers receive nothing

#### Scenario: Provider signals initial scan done
- **WHEN** a provider's `watch` promise resolves
- **THEN** the core treats that provider's initial snapshot as complete for the purpose of `ready`

### Requirement: Activity and subagent facts
A provider SHALL report turn facts (turn started, tool started, tool finished, turn ended with completed/failed/interrupted and optional error message) and subagent facts (subagent started, subagent ended with a final status) through `ctx.emit`. The core SHALL fold turn facts into `session.activity`, maintain `openSubagents`, dedupe, and apply the ordering rules. The core SHALL cancel open subagents when their session closes. Providers own every harness-specific decision about what counts as a turn end, a failure, a foreground subagent cut off by idle, or a subagent completion.

#### Scenario: Duplicate subagent end
- **WHEN** a provider reports `subagent ended` twice for one id
- **THEN** consumers receive one `subagent:end`

#### Scenario: Subagent end without start
- **WHEN** a provider reports an end for a subagent id it never started
- **THEN** nothing is emitted

#### Scenario: Watch-only provider without activity
- **WHEN** a provider reports no turn facts
- **THEN** `activity` is `{ openSubagents: 0 }` and no `session:activity` fires

### Requirement: Event-driven only
Per ADR 0001 (`docs/adr/0001-never-poll.md`), providers and helpers SHALL discover changes only through operating-system notifications: filesystem watches (fs.watch, FSEvents, kqueue, inotify) and process events (kqueue `EVFILT_PROC` on macOS, `pidfd`/netlink process connector on Linux). They SHALL NOT use interval timers to re-read paths, re-run commands, or scan the process table. A one-time system call made in direct response to an event (for example reading a pid's start time when a session file appears) is allowed. A path SHALL be re-read only because a notification named it or a sibling in the same watched directory.

#### Scenario: No timers while idle
- **WHEN** an instance has started and nothing on disk or in the process table changes
- **THEN** no timer of any kind is armed anywhere in the core, helpers, or providers

#### Scenario: Reaction is targeted
- **WHEN** one session file among fifty changes
- **THEN** only that file is re-read, and no journal or other session file is touched

### Requirement: Debounce with a latency ceiling
Every watch helper SHALL coalesce notification bursts per path with a trailing quiet window (default 25 ms), restarted by each further notification for that path, and SHALL enforce a maximum latency (default 1000 ms) after which the path is read even if notifications have not stopped. Both values SHALL be configurable on the helper. A debounce timer SHALL exist only between a notification and its serviced read.

#### Scenario: Burst coalesced
- **WHEN** a file receives 100 notifications within 200 ms and then goes quiet
- **THEN** it is read once, about 25 ms after the last notification

#### Scenario: Continuous writer is not starved
- **WHEN** a file is written 30 times a second for 10 seconds
- **THEN** it is read about once a second throughout, roughly 10 reads, not 300 and not 0

#### Scenario: Single write is prompt
- **WHEN** one notification arrives and nothing follows
- **THEN** the read happens within the quiet window, not after the ceiling

### Requirement: Process liveness is event-driven
A session bound to a pid SHALL be closed when that process exits, without polling. The `WatchContext` SHALL expose `processInfo(pid)` for the one-time probe and `watchProcess(pid, onExit)` for exit notification. `watchProcess` SHALL be implemented with a kernel process-event facility where one is available. Where it is not, it SHALL report `unsupported`, and the provider SHALL re-validate the pid only when another event for that session fires (session-file rewrite, journal append, or a sibling entry in the sessions directory changing). The core SHALL expose `reconcile(pid?)` so a consumer with its own process facts can request one re-validation; this is an event from the consumer, not a schedule.

#### Scenario: Process killed without cleanup
- **WHEN** a live process is `kill -9`ed and its session file remains on disk
- **THEN** `session:close` fires from the process exit event, with the stale file ignored thereafter until it is rewritten by a validated process

#### Scenario: Reconcile from the host
- **WHEN** `watchProcess` is unsupported and the consumer calls `reconcile(pid)` after observing the process exit
- **THEN** the pid is checked once, `session:close` fires, and no timer is armed

#### Scenario: Stale file on a later event
- **WHEN** `watchProcess` is unsupported, a process died leaving its file, and another entry in `sessions/` later changes
- **THEN** the dead pid's file is re-validated as part of servicing that event and its session is closed

### Requirement: Injected filesystem
All file access in providers SHALL go through the `WatchContext`/`ListContext`/`InspectContext` file interface (`readFile`, `readDir`, `stat`, `open` for bounded ranges, `watchDir`, `watchFile`, `tailJsonl`), never `node:fs` directly. The default implementation is the local filesystem. A consumer MAY supply another implementation (for example one that brokers to a remote machine over SSH) and every requirement in this change SHALL hold against it, provided it delivers change notifications.

#### Scenario: Remote home
- **WHEN** an instance is created with a file interface that reads a remote `~/.claude` and forwards its notifications
- **THEN** sessions on that machine are emitted exactly as local ones, and no local path is touched

#### Scenario: Provider bypasses the interface
- **WHEN** a provider imports `node:fs`
- **THEN** the neutrality test fails

### Requirement: Shared watch helpers
The package SHALL provide helpers that providers use instead of writing their own watchers.
- `watchDir(path, onChange, { quietMs, maxLatencyMs })`: performs an initial scan, reports create/change/delete per entry, decides create/delete by existence after the burst rather than by event type, and coalesces bursts per entry.
- `watchFile(path, onChange, { quietMs, maxLatencyMs })`
- `tailJsonl(path, { backlog? })`: yields complete JSON lines from a byte offset, then appended lines, reading only on notification.
- `processInfo(pid)`: one-time `{ alive, startTime? }` probe.
- `watchProcess(pid, onExit)`: process exit notification, or `unsupported`.

When a watched directory does not exist, `watchDir` SHALL watch the nearest existing ancestor and begin watching once the directory appears, re-arming one level at a time. `watchDir` SHALL open its watch before it performs the initial scan, so an entry created while the scan runs is reported, and SHALL report each entry's creation once. When the watched directory is removed, `watchDir` SHALL report a delete for every entry it knew and re-arm as for a missing directory.

`tailJsonl` SHALL read each byte of the file once. With `backlog: 'separate'`, the complete records present when the tail opens SHALL be delivered together through the handle's `backlog` promise and SHALL NOT be yielded by iteration, which then yields only later appends; this lets a caller tell stored records from live ones without reading the file twice. `tailJsonl` SHALL decode UTF-8 across read boundaries, so a multi-byte character split between two reads is yielded intact. When reading the tailed file fails, iteration SHALL end by throwing that error, so the caller can report it; it SHALL NOT surface as an unhandled rejection.

A helper SHALL NOT open a watch after it has been closed, whatever it was awaiting at the time.

#### Scenario: Directory created later
- **WHEN** `watchDir` is called on a missing directory and that directory is then created with a file inside
- **THEN** a create is reported for that file without polling

#### Scenario: Atomic rewrite
- **WHEN** a watched file is replaced by writing a temporary file and renaming it over the original
- **THEN** a single change is reported and no delete is reported for that entry

#### Scenario: Truncated journal
- **WHEN** a tailed JSONL file shrinks
- **THEN** `tailJsonl` restarts from offset zero instead of yielding corrupt lines

#### Scenario: Entry created during the initial scan
- **WHEN** an entry is created in a watched directory after the watch is open and before the initial scan has listed it
- **THEN** exactly one create is reported for it

#### Scenario: Directory removed and created again
- **WHEN** a watched directory holding one entry is removed, then created again with a new entry
- **THEN** a delete is reported for the old entry and a create for the new one, without polling

#### Scenario: Backlog delivered separately
- **WHEN** a file holding two records is tailed with `backlog: 'separate'` and a third record is then appended
- **THEN** `backlog` resolves with the first two records, iteration yields only the third, and the first two were read from disk once

#### Scenario: Two levels missing
- **WHEN** `watchDir` is called on `<home>/sessions` while `<home>` does not exist, then `<home>` is created with another file in it, then `<home>/sessions` with an entry
- **THEN** the only change reported is the create of that entry in `<home>/sessions`

#### Scenario: Closed while starting
- **WHEN** `watchDir` is closed while its initial scan, or its walk up to an existing ancestor, is still in progress
- **THEN** no watch is left open and no change is reported

#### Scenario: Read failure
- **WHEN** reading a tailed file fails
- **THEN** iteration ends by throwing that error

#### Scenario: Character split across reads
- **WHEN** a line containing a multi-byte character is written in two parts that split that character, with a read between them
- **THEN** the record is yielded once, complete, with the character intact

### Requirement: watchFile follows the path, not the inode
`watchFile` SHALL watch the parent directory and filter events by the target filename. It SHALL NOT attach the kernel watch to the file inode. That way a tmp-then-rename rewrite (the writer creates a sibling and renames it over the target) keeps delivering: inotify follows the inode, so a watch on the file itself goes silent after the first replace, while a directory watch follows the path. The filename filter means sibling writes in the parent are ignored. When the parent does not exist, `watchFile` SHALL fall back the same way `watchDir` does for a missing directory (nearest existing ancestor, re-arm one level at a time).

#### Scenario: Atomic rewrite keeps delivering
- **WHEN** a watched file is replaced by writing a temporary sibling and renaming it over the original, and that happens twice
- **THEN** a change is reported for each rewrite, including the second

#### Scenario: Sibling ignored
- **WHEN** another file in the parent directory is written
- **THEN** no change is reported for the watched file

### Requirement: Normalized session events
Providers SHALL map harness records into these normalized kinds:
- `user` (text)
- `assistant` (text, model)
- `tool` (id, name)
- `tool-result` (id, isError)
- `title` (title, source: `harness` | `user` | `prompt`)
- `turn-end`
- `subagent` (id, title, type, background)
- `subagent-end` (id, status)
- `error` (message)

Every item SHALL carry `raw` with the original record and `at` (epoch ms) when the record has a timestamp. Records with no mapping SHALL be skipped by `transcript()`. They MAY be yielded by `events()` as kind `other`.

`transcript()` SHALL group these into `Turn` objects: one per `user` prompt, holding the events up to and including its `turn-end` (or the next prompt), with `startedAt`, `endedAt`, and `outcome` (`completed` | `failed` | `interrupted` | `open`).

#### Scenario: Turn grouping
- **WHEN** a journal holds two prompts, each followed by assistant text and a `turn-end`
- **THEN** `transcript()` yields two `Turn`s with `outcome` `completed`

### Requirement: Title precedence
When more than one title source exists for a session, the core SHALL apply, highest first: a title the user set explicitly (`user`), a title the harness generated (`harness`), the session file's process name if the provider supplies one, and the first real prompt (`prompt`). A lower-priority source SHALL NOT overwrite a higher one already set. `session:update` SHALL fire when the effective title changes.

#### Scenario: Prompt does not replace a generated title
- **WHEN** a session has a harness title and a new prompt arrives
- **THEN** `title` is unchanged

#### Scenario: User title wins
- **WHEN** a session has a harness title and the user then sets a custom title
- **THEN** `title` becomes the custom title and a later harness title does not replace it

#### Scenario: Unmapped bookkeeping record
- **WHEN** a journal contains a bookkeeping record
- **THEN** `transcript()` skips it

### Requirement: Fail closed on bad input
Providers SHALL ignore malformed, oversized, or unvalidated session records instead of guessing. A rejected record SHALL NOT produce a session event.

#### Scenario: Malformed session file
- **WHEN** a session file contains invalid JSON
- **THEN** no event is emitted for it and the watch keeps running

### Requirement: Conformance kit
The package SHALL export a conformance kit that runs the lifecycle contract against any provider. The test author supplies a fixture driver that creates, rewrites, and removes that harness's files in a temporary home. The kit SHALL cover:
- catch-up and ready
- create vs open
- status dedupe
- conversation switch as close then open
- close retaining history
- stop releasing watches
- no timers while idle
- burst coalescing and the latency ceiling
- process exit closes the session (via `watchProcess` or `reconcile`)
- journal relocation keeps the session open and does not replay finished subagents
- title precedence
- activity: tool start/finish, turn completed, turn failed with the error standing through idle
- subagents: start, end, nested parent, background outliving the turn, cancel on close, catch-up of a running subagent

#### Scenario: Reference provider passes
- **WHEN** the conformance kit runs against the Claude Code provider with its fixture driver
- **THEN** every conformance case passes

#### Scenario: Grok Build provider passes
- **WHEN** the conformance kit runs against the Grok Build provider with its fixture driver
- **THEN** every conformance case passes

#### Scenario: Codex CLI provider passes
- **WHEN** the conformance kit runs against the Codex CLI provider with its fixture driver
- **THEN** every conformance case passes

#### Scenario: In-memory provider passes
- **WHEN** the conformance kit runs against a minimal in-memory test provider
- **THEN** every conformance case passes, proving the kit has no harness assumptions

### Requirement: Asynchronous failure reporting
The `WatchContext` SHALL expose `reportError(error)`. A provider SHALL use it for any failure that happens after `watch` has returned (for example while handling a tailed record) instead of throwing into a callback or discarding the error. The core SHALL emit each report as an `error` event naming that provider. A provider SHALL keep observing after it reports: one record that cannot be handled SHALL NOT end the tail it came from.

#### Scenario: Bad record does not end the tail
- **WHEN** handling one tailed record fails and further records are then appended
- **THEN** one `error` is emitted naming the provider, and the later records still produce their events

### Requirement: Inspect stops on request
When the core asks a provider to follow a session (`inspect` with `follow`), the `InspectContext` SHALL carry an `AbortSignal`. When it aborts, the provider SHALL stop following: release every watch it opened for that call and finish the iteration, even if it is waiting for the next record at that moment. A provider whose `inspect` does not follow MAY ignore the signal.

#### Scenario: Abort while idle
- **WHEN** a provider is following a journal that is not changing and the signal aborts
- **THEN** the iteration finishes and the journal is no longer watched

### Requirement: Catch-up after watch churn
The file interface MAY implement `onWatchChurn(listener)`, returning an unsubscribe function. An implementation whose watches can drop events while another watch is being opened or closed SHALL implement it and SHALL call every listener after each watch it opens or closes. The default local filesystem SHALL implement it on macOS, for every watch opened through it anywhere in the process, and SHALL NOT implement it where the platform does not have the defect.

While it is open, every shared watch helper SHALL subscribe when the file interface offers `onWatchChurn`, and SHALL unsubscribe when it closes. After churn a helper SHALL re-verify what it covers and service only what differs from what it last serviced:
- `watchDir`: entries that appeared are reported as created, entries that are gone as deleted, and an entry whose size or modification time changed as changed. While waiting for a missing directory it SHALL check for that directory.
- `watchFile`: a change is reported when the file's existence, size, or modification time differs.
- `tailJsonl`: bytes appended since the last read are read and their records yielded.

The re-verification SHALL go through the helper's debounce, so a burst of opens and closes causes one pass, and the pass happens after the churn rather than during it. Because a rebuild can outlast the debounce on a loaded machine, the helper SHALL make one more pass the latency ceiling (`maxLatencyMs`) after the first churn of a burst, so a burst causes at most two passes. Both SHALL be caused only by churn, never by a clock: a timer exists only between a churn and the last pass it causes, and once that pass has run no timer remains. An entry that did not change SHALL NOT be reported and SHALL NOT be read. A helper's own open counts as churn.

#### Scenario: Status rewrite lost while another session binds
- **WHEN** a session file is rewritten, its notification is never delivered, and another watch is opened at that moment
- **THEN** `watchDir` reports one change for that session file within the debounce window, and reports nothing for the other entries

#### Scenario: Journal append lost
- **WHEN** records are appended to a tailed journal, the notification is never delivered, and churn follows
- **THEN** the appended records are yielded once

#### Scenario: Entry created or removed unseen
- **WHEN** an entry is created and another removed without notifications, and churn follows
- **THEN** one create and one delete are reported

#### Scenario: Burst of opens
- **WHEN** ten watches open within a few milliseconds
- **THEN** each open helper re-verifies once after the debounce and once more at the latency ceiling, and no more

#### Scenario: Rebuild slower than the debounce
- **WHEN** a file is rewritten after the first pass has run but before the watch stream has been rebuilt, and its notification is never delivered
- **THEN** the second pass reports the change

#### Scenario: Nothing changed
- **WHEN** churn happens and nothing a helper covers has changed
- **THEN** it reports nothing, and no timer remains once the second pass has run

#### Scenario: Closed helper
- **WHEN** a helper is closed and churn follows
- **THEN** it is no longer subscribed and does nothing

#### Scenario: Established watch under churn on macOS
- **WHEN** 200 files are created in a directory watched by `watchDir` while other watches open and close around every write
- **THEN** all 200 creates are reported

#### Scenario: Filesystem without the defect
- **WHEN** the file interface does not implement `onWatchChurn`
- **THEN** the helpers behave exactly as without this requirement

### Requirement: Open-file holders probe
The `Processes` interface MAY implement `holders(path)` and `heldUnder(directory)`, each a one-time probe of which pids currently have the named file (or files under the directory) open. A provider whose harness writes no pid index SHALL use these probes, when present, to bind live sessions. A missing implementation SHALL NOT be treated as an error: that provider emits no live sessions from open files and still serves history. The probe SHALL be called only in response to start, a filesystem notification, or `reconcile`; it SHALL NOT run on a timer. The default local `Processes` SHALL implement both (via `lsof` on macOS and `/proc/*/fd` on Linux).

#### Scenario: Held file at start
- **WHEN** `heldUnder(sessionsDir)` is called and a process has a rollout open
- **THEN** that path and pid are returned once, and no timer is armed

#### Scenario: Probe absent
- **WHEN** a custom `Processes` implements only `info` and `watch`
- **THEN** providers that need holders emit no live sessions from open files and do not throw

### Requirement: Terminal records for providers
The watch context SHALL expose `terminals.subscribe(listener)`, returning an unsubscribe function. The listener SHALL receive each decoded OSC 7501 record with the `terminalId` and shell `pid` of the terminal it came from, and a close notice when that terminal's handle closes. On subscribe the listener SHALL first receive each attached terminal's replay state, root before children, then live records in order. A listener that throws SHALL be reported as a provider error and SHALL NOT stop delivery to other providers. A session input MAY carry `terminalId`.

#### Scenario: Late subscriber
- **WHEN** a provider subscribes after a terminal has reported `state=working:id=ses_1`
- **THEN** it receives that record before any later one

#### Scenario: Throwing listener
- **WHEN** one provider's terminal listener throws
- **THEN** an `error` event names that provider and other providers still receive the record

### Requirement: OpenCode fixture driver
The testing entry point SHALL export `createOpenCodeFixtureDriver({ dataDir })`, which creates an OpenCode 2 database with the tables and columns the provider reads, writes sessions, messages, parts and turn ends into it as OpenCode does, and returns the OSC 7501 payloads OpenCode writes for a session's root and child states. OpenCode SHALL be exempt from the conformance kit's process-file lifecycle, because its live sessions come only from terminal records; its provider tests SHALL cover the same lifecycle through the driver.

#### Scenario: Driver feeds a terminal
- **WHEN** a test creates a session with the driver, attaches a terminal and passes the driver's `working` payload
- **THEN** the OpenCode provider reports that session live with the terminal's `terminalId`
