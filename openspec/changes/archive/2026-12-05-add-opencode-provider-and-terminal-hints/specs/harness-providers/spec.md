## ADDED Requirements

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
