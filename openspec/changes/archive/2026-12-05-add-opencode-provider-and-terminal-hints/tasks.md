## 1. Terminal hints in the core

- [x] 1.1 OSC 7501 decoder: first-`=` split, states, empty id malformed, strict base64 + fatal UTF-8 per field, `?` ignored, 4096-byte limit. Verified by unit tests for every state and malformed case.
- [x] 1.2 `instance.terminals.attach({ id, pid? })` with `osc`/`close`; state kept before `start()`, cleared on `stop()`; re-attach closes the old handle; replay state (root, child ids incl. cleared, root clear drops children, 64-id cap). Verified by instance tests for each agent-sessions scenario.
- [x] 1.3 `ctx.terminals.subscribe` with replay-then-live and listener-error isolation; `terminalId` on `SessionInput`/`Session`, removed on close with `pid`. Verified by instance tests including same-shape with `terminalId`.
- [x] 1.4 Export the hint types from `src/index.ts` and cover them in `test/types/`. Verified by `npm test`.

## 2. OpenCode provider

- [x] 2.1 Path resolution (`$OPENCODE_DB`, `dataDir`, XDG) and read helpers for `session_v2`, `session_message`, `session_part`. Verified by tests against a fixture database, skipped where `node:sqlite` is missing.
- [x] 2.2 `createOpenCodeFixtureDriver` in `./testing`. Verified by its use in 2.3–2.5.
- [x] 2.3 `list` (order, `since`, `id`, model from `session_v2.model`) and `inspect` (with `follow` and abort). Verified by fixture tests.
- [x] 2.4 `watch`: held-open db/WAL watch, database created later, terminal subscription, binding (direct and hashed ids, held unknown ids, first binding wins), pid via `tty` + `holders`, process watch or `revalidate`, close rules, status, turn start/end, tool activity, title/model updates. Verified by provider tests with fake `Processes`, and `installTimerGuard` shows no timers while idle.
- [x] 2.5 Export `opencode()`, add it to `builtInProviders`, add OpenCode paths and `OPENCODE_DB` to the neutrality test. Verified by export and neutrality tests.

## 3. Docs and checks

- [x] 3.1 README: OpenCode in the compatibility SVG and footnotes, a "Terminal hints" section, fix prose that says every live session has a pid or counts five built-ins; research note status from parked to built. Verified by reading the rendered README.
- [x] 3.2 `npm run lint`, `npm run build`, `npm test`, `openspec validate --all`. Verified by exit status.
- [x] 3.3 Live check: attach a terminal, pass a captured OpenCode 2.4.2 record sequence, against the real database and processes, and see the session bound with the TUI pid. Verified by the recorded output.
