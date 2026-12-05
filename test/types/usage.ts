import type { Fs, Processes } from '../../src/helpers/types.js';
import { AllYourAgents } from '../../src/index.js';
import type { Provider, WatchContext } from '../../src/provider.js';
import { codexCli } from '../../src/providers/codex-cli/index.js';
import { grokBuild } from '../../src/providers/grok-build/index.js';
import { ohMyPi } from '../../src/providers/oh-my-pi/index.js';
import type {
	EventMeta,
	Harness,
	Session,
	SessionActivity,
	SessionEvent,
	SessionFilter,
	SessionKind,
	SessionSnapshot,
	SessionStatus,
	Subagent,
	SubagentStatus,
	TitleSource,
	Turn,
	TurnFact,
} from '../../src/types.js';

const harness: Harness = 'ClaudeCode';
const status: SessionStatus = 'running';
const kind: SessionKind = 'headless';
const filter: SessionFilter = { since: 0, kind, harness, cwd: '/tmp', live: true };
const meta: EventMeta = { catchUp: true };

const snapshot: SessionSnapshot = {
	id: 's1',
	harness,
	provider: 'claude-code',
	kind,
	cwd: '/tmp',
	title: 't',
	startedAt: 1,
	updatedAt: 2,
};

const activity: SessionActivity = { openSubagents: 0, lastTurn: 'completed', lastTurnEndedAt: 1 };

const events: SessionEvent[] = [
	{ kind: 'user', text: 'hi', raw: {}, at: 1 },
	{ kind: 'assistant', text: 'yo', model: 'x', raw: {}, at: 2 },
	{ kind: 'tool', id: 't1', name: 'Bash', raw: {} },
	{ kind: 'tool-result', id: 't1', isError: false, raw: {} },
	{ kind: 'title', title: 'Hello', source: 'harness', raw: {} },
	{ kind: 'turn-end', raw: {} },
	{ kind: 'subagent', id: 'a1', title: 'Explore', type: 'Explore', background: false, raw: {} },
	{ kind: 'subagent-end', id: 'a1', status: 'completed', raw: {} },
	{ kind: 'error', message: 'nope', raw: {} },
	{ kind: 'other', raw: {} },
];

const turn: Turn = { events, outcome: 'completed', startedAt: 1, endedAt: 2 };

const session = {
	...snapshot,
	activity,
	status,
	transcript: async function* () {
		yield turn;
	},
	events: () => ({
		close() {},
		async *[Symbol.asyncIterator]() {
			yield* events;
		},
	}),
	subagents: async () => [] as Subagent[],
} satisfies Session;

const source: TitleSource = 'prompt';
const subStatus: SubagentStatus = 'running';
const fact: TurnFact = { type: 'turn-started' };

void filter;
void meta;
void session;
void source;
void subStatus;
void fact;

const fs = {} as Fs;
const processes = {} as Processes;

const provider: Provider = {
	id: 'custom',
	harness: 'Example',
	watch(ctx: WatchContext) {
		ctx.emit('session:create', { id: '1', harness: 'Example', provider: 'custom' });
		ctx.emit('session:status', { id: '1', status: 'idle' });
		ctx.emit('title', { id: '1', title: 'n', source: 'process' });
		ctx.emit('turn', { sessionId: '1', type: 'turn-started' });
		return () => {
			void ctx.fs;
			void ctx.processes;
			void fs;
			void processes;
		};
	},
};

void provider;

const grok: Provider = grokBuild({ home: '/tmp/grok' });
const grokHarness: Harness = grok.harness;
void grokHarness;

const codex: Provider = codexCli({ home: '/tmp/codex' });
void codex.harness;

const omp: Provider = ohMyPi({ home: '/tmp/omp' });
void omp.harness;
// A consumer may bring its own SQLite reader, or turn the built-in one off.
void AllYourAgents({ providers: [omp], sqlite: false });
void AllYourAgents({ providers: [omp], sqlite: { query: async () => [] } });

// AntiGravity can be selected independently with a custom data home.
import { antigravityCli } from '../../src/index.js';

antigravityCli({ home: '/tmp/agy-data' });

// Terminal hints: a host hands over OSC payloads it parsed, and providers subscribe.
import type {
	TerminalAttachOptions,
	TerminalClosed,
	TerminalEvent,
	TerminalHandle,
	TerminalHint,
	TerminalRecord,
	TerminalRecordState,
} from '../../src/index.js';
import { opencode } from '../../src/index.js';
import { createOpenCodeFixtureDriver, type OpenCodePayloads } from '../../src/testing/index.js';

const hosted = AllYourAgents({ providers: [opencode({ dataDir: '/tmp/opencode' })] });
const attach: TerminalAttachOptions = { id: 't1', pid: 4242 };
const handle: TerminalHandle = hosted.terminals.attach(attach);
handle.osc(7501, 'state=working:id=ses_1:app=opencode');
handle.osc('9', '4;3');
handle.close();
const recordState: TerminalRecordState = 'blocked';
const record: TerminalRecord = { state: recordState, kind: 'permission', id: 'ses_1', app: 'x' };
const hint: TerminalHint = { ...record, terminalId: 't1', pid: 1 };
const closedNotice: TerminalClosed = { terminalId: 't1', closed: true };
const terminalEvents: TerminalEvent[] = [hint, closedNotice];
void terminalEvents;
const bound: Session = { ...session, terminalId: 't1' };
void bound;
const listener: Provider = {
	id: 'hints',
	harness: 'Example',
	watch(ctx) {
		const unsubscribe = ctx.terminals.subscribe((event) => {
			if ('closed' in event) return;
			ctx.emit('session:create', {
				id: event.id ?? 'root',
				harness: 'Example',
				provider: 'hints',
				terminalId: event.terminalId,
				...(event.pid != null ? { pid: event.pid } : {}),
			});
		});
		return unsubscribe;
	},
};
void listener;
void (async () => {
	const oc = createOpenCodeFixtureDriver({ dataDir: '/tmp/opencode' });
	const id = await oc.createSession({ cwd: '/tmp/app', title: 't' });
	await oc.runTurn(id);
	const payloads: OpenCodePayloads = oc.payloads(id);
	for (const p of payloads.turn) handle.osc(7501, p);
	oc.processes.tui(10, 'pts/3', 9);
	void oc.db;
	void (await oc.prepareLog());
});
