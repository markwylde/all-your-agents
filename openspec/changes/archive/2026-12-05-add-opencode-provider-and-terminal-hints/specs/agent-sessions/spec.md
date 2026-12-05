## ADDED Requirements

### Requirement: Terminal hints
The instance SHALL expose `terminals.attach({ id, pid? })`, where `id` is a non-empty host terminal id and `pid` is that terminal's shell process. It SHALL return a handle with `osc(code, payload)` and `close()`. `osc` SHALL accept an OSC code and the payload after `<code>;`, already split from the terminal stream by the host. The core SHALL decode code `7501` payloads into records and SHALL ignore every other code and any malformed payload. Hints SHALL be consumer events: they SHALL NOT start a timer or poll.

#### Scenario: Record reaches providers
- **WHEN** a host calls `osc(7501, 'state=working:id=ses_1:app=opencode')` on an attached terminal
- **THEN** every provider subscribed to terminal records receives `{ terminalId, pid, state: 'working', id: 'ses_1', app: 'opencode' }` once

#### Scenario: Unknown code ignored
- **WHEN** a host calls `osc(9, '4;3')`
- **THEN** no provider receives anything and nothing throws

### Requirement: Terminal hint lifecycle
Hints given before `start()` SHALL be kept as terminal state and delivered to providers when they subscribe during `start()`. After `stop()` the instance SHALL forget every attached terminal and ignore its handles. A handle SHALL be ignored after `close()`, and closing it SHALL deliver one close notice. Attaching an id that is already attached SHALL close the earlier handle, with its close notice, and start fresh state.

#### Scenario: Attached before start
- **WHEN** a host attaches a terminal and passes a record, then calls `start()`
- **THEN** providers receive that record when they subscribe

#### Scenario: Closed terminal
- **WHEN** a host closes a terminal handle
- **THEN** subscribed providers receive one close notice for that terminal id, and later `osc` calls on the handle do nothing

#### Scenario: Re-attached id
- **WHEN** a host attaches `t1` again while it is attached
- **THEN** providers receive a close notice for `t1` before any record from the new handle

### Requirement: Terminal replay state
For each attached terminal the core SHALL keep the latest root record (no `id`) and the latest record per child `id`, including a child's `state=clear`. A root `state=clear` SHALL discard the child records. The core SHALL keep at most 64 child ids per terminal, discarding the least recently updated, and SHALL ignore payloads over 4096 bytes.

#### Scenario: Program exited
- **WHEN** a terminal reported child records and then a root `state=clear`
- **THEN** its replay state holds only that root record

#### Scenario: Many ids
- **WHEN** a terminal reports 100 distinct child ids
- **THEN** its replay state holds the 64 most recently updated

### Requirement: OSC 7501 record decoding
An OSC 7501 payload SHALL be decoded as `:`-separated pairs, each split at its first `=`. A record SHALL have a `state` of `idle`, `working`, `done`, `blocked`, `error` or `clear`; a payload without one, or with an empty `id`, is malformed. `id`, `app` and `kind` SHALL be kept as given. `title` and `msg` SHALL be decoded from strict base64 as fatal UTF-8, and only that field SHALL be dropped when it does not decode. A payload starting with `?` is a capability query or reply and SHALL be ignored.

#### Scenario: Base64 title
- **WHEN** the payload is `state=working:id=ses_1:app=opencode:title=SGVsbG8=`
- **THEN** the record's title is `Hello`

#### Scenario: Bad base64
- **WHEN** the payload is `state=working:id=ses_1:title=%%%`
- **THEN** the record has state `working` and id `ses_1` and no title

#### Scenario: Query ignored
- **WHEN** the payload is `?`
- **THEN** no record is produced

## MODIFIED Requirements

### Requirement: Session shape
Every emitted or returned session SHALL have `id`, `harness`, `provider`, and `activity`. It MAY have `pid`, `cwd`, `title`, `status`, `waitingFor`, `startedAt`, `updatedAt`, `kind` (`interactive` or `headless`), `model` (the model that produced the most recent reply, as the harness names it), and `terminalId` (the host terminal a terminal hint bound it to). `status` SHALL be one of `running`, `waiting`, or `idle`, or be absent when the provider cannot tell. `waitingFor` SHALL be present only when `status` is `waiting`. `pid` and `terminalId` SHALL be present only while the session is live. A field that is unknown SHALL be absent rather than present with an `undefined` value, whichever query or event returned the session.

#### Scenario: Unknown status omitted
- **WHEN** a provider cannot determine status
- **THEN** the session has no `status` field rather than a guessed value

#### Scenario: Same shape from every source
- **WHEN** the same live session is obtained from an event, from `running()`, from `sessions()`, and from `get(id)`
- **THEN** all four have the same own keys and values, and `activity` is a copy that later changes do not mutate

#### Scenario: Terminal-bound session
- **WHEN** a provider binds a live session through an attached terminal
- **THEN** the session carries that terminal's `terminalId` until it closes, and the closed session has neither `pid` nor `terminalId`
