import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLocalFs } from '../../../src/helpers/fs.js';
import { installTimerGuard } from '../../../src/helpers/no-timers.js';
import { createLocalSqlite } from '../../../src/helpers/sqlite.js';
import type { Processes, Sqlite } from '../../../src/helpers/types.js';
import { AllYourAgents, opencode, type Session, type SessionEvent } from '../../../src/index.js';
import { createOpenCodeFixtureDriver } from '../../../src/testing/index.js';
import { sleep, waitFor } from '../../util/wait.js';

delete process.env.OPENCODE_DB;
const sqlite = await createLocalSqlite();
const skip = sqlite ? false : 'this Node has no built-in SQLite';
const realSetTimeout = globalThis.setTimeout;
const SHELL = 500;
const TUI = 501;

async function fixture(o: { init?: boolean; processes?: Processes; sqlite?: Sqlite } = {}) {
	const dataDir = await mkdtemp(join(tmpdir(), 'aya-oc-'));
	const driver = createOpenCodeFixtureDriver({ dataDir });
	if (o.init !== false) await driver.init();
	driver.processes.tui(TUI, 'pts/3', SHELL);
	// The daemon holds the log too, with no terminal.
	driver.processes.holder(400);
	const aya = AllYourAgents({
		providers: [opencode({ dataDir })],
		processes: o.processes ?? driver.processes,
		...(o.sqlite ? { sqlite: o.sqlite } : sqlite ? { sqlite } : {}),
		debounce: { quietMs: 5, maxLatencyMs: 30 },
	});
	const errors: unknown[] = [];
	const events: string[] = [];
	aya.on('error', (e) => errors.push(e));
	for (const name of ['session:create', 'session:open', 'session:close'] as const)
		aya.on(name, (s) => events.push(`${name.slice(8)}:${s.id}`));
	const live = (id: string): Session | undefined => aya.running().find((s) => s.id === id);
	return {
		dataDir,
		driver,
		aya,
		errors,
		events,
		live,
		async cleanup() {
			await aya.stop();
			await rm(dataDir, { recursive: true, force: true });
		},
	};
}

test('no SQLite: nothing emitted, nothing reported', async () => {
	const dataDir = await mkdtemp(join(tmpdir(), 'aya-oc-'));
	const aya = AllYourAgents({ providers: [opencode({ dataDir })], sqlite: false });
	const errors: unknown[] = [];
	aya.on('error', (e) => errors.push(e));
	try {
		await aya.start();
		aya.terminals.attach({ id: 't1', pid: 1 }).osc(7501, 'state=working:id=ses_1:app=opencode');
		assert.deepEqual(aya.running(), []);
		assert.deepEqual(await aya.sessions(), []);
		assert.deepEqual(errors, []);
	} finally {
		await aya.stop();
		await rm(dataDir, { recursive: true, force: true });
	}
});

test('list: root sessions oldest first, with since, id and model', { skip }, async () => {
	const f = await fixture();
	try {
		const a = await f.driver.createSession({ cwd: '/w/a', title: 'First' });
		await sleep(5);
		const b = await f.driver.createSession({
			cwd: '/w/b',
			model: { id: 'deepseek/v4', providerID: 'openrouter' },
		});
		await f.driver.createSession({ parentId: a });
		await f.driver.archive(await f.driver.createSession());
		const all = await f.aya.sessions();
		assert.deepEqual(
			all.map((s) => s.id),
			[a, b],
		);
		const first = all[0] as Session;
		assert.equal(first.harness, 'OpenCode');
		assert.equal(first.provider, 'opencode');
		assert.equal(first.cwd, '/w/a');
		assert.equal(first.title, 'First');
		assert.equal(first.model, 'fixture/fixture-model');
		assert.equal(typeof first.startedAt, 'number');
		assert.equal(all[1]?.model, 'openrouter/deepseek/v4');
		const since = (all[1]?.updatedAt ?? 0) as number;
		assert.deepEqual(
			(await f.aya.sessions({ since })).map((s) => s.id),
			[b],
		);
		assert.equal((await f.aya.get(b))?.cwd, '/w/b');
		assert.equal(await f.aya.get('ses_missing'), undefined);
	} finally {
		await f.cleanup();
	}
});

test('inspect: transcript in stored order, and follow until aborted', { skip }, async () => {
	const f = await fixture();
	try {
		const id = await f.driver.createSession();
		await f.driver.runTurn(id, { text: 'Do it' });
		const session = (await f.aya.get(id)) as Session;
		const turns = [];
		for await (const turn of session.transcript()) turns.push(turn);
		assert.equal(turns.length, 1);
		assert.deepEqual(
			turns[0]?.events.map((e) => e.kind),
			['user', 'tool', 'tool-result', 'assistant', 'turn-end'],
		);
		const events = turns[0]?.events ?? [];
		assert.equal(turns[0]?.outcome, 'completed');
		assert.equal((events[0] as { text: string }).text, 'Do it');
		assert.equal((events[3] as { model?: string }).model, 'fixture/fixture-model');

		const stream = session.events();
		const seen: SessionEvent[] = [];
		const done = (async () => {
			for await (const event of stream) seen.push(event);
		})();
		await waitFor(() => seen.length === 5);
		await f.driver.startTurn(id, 'Again');
		await f.driver.failReply(id, 'boom');
		await f.driver.endTurn(id, 'failed');
		await waitFor(() => seen.length === 8);
		assert.deepEqual(
			seen.slice(5).map((e) => e.kind),
			['user', 'error', 'turn-end'],
		);
		stream.close();
		await done;
	} finally {
		await f.cleanup();
	}
});

test('a session named in a terminal goes live with terminalId and the TUI pid', {
	skip,
}, async () => {
	const f = await fixture();
	try {
		const id = await f.driver.createSession({ cwd: '/w', title: 'Fix it' });
		await f.aya.start();
		const t = f.aya.terminals.attach({ id: 't1', pid: SHELL });
		const p = f.driver.payloads(id);
		t.osc(7501, p.idle);
		t.osc(7501, p.rootWorking);
		assert.equal(f.aya.running().length, 0);
		t.osc(7501, p.working);
		const s = await waitFor(() => f.live(id));
		assert.equal(s.terminalId, 't1');
		assert.equal(s.pid, TUI);
		assert.equal(s.status, 'running');
		assert.equal(s.cwd, '/w');
		assert.equal(s.title, 'Fix it');
		assert.equal(s.model, 'fixture/fixture-model');
		assert.deepEqual(f.events, [`create:${id}`]);
		assert.deepEqual(f.errors, []);
	} finally {
		await f.cleanup();
	}
});

test('turns: status follows the database, a cleared child stays live, each turn end reported', {
	skip,
}, async () => {
	const f = await fixture();
	try {
		const id = await f.driver.createSession();
		await f.aya.start();
		const ends: number[] = [];
		const tools: string[] = [];
		f.aya.on('session:activity', (s) => {
			if (s.activity.tool) tools.push(s.activity.tool.name);
			if (s.activity.lastTurnEndedAt != null && !ends.includes(s.activity.lastTurnEndedAt))
				ends.push(s.activity.lastTurnEndedAt);
		});
		const t = f.aya.terminals.attach({ id: 't1', pid: SHELL });
		const p = f.driver.payloads(id);
		await f.driver.startTurn(id);
		t.osc(7501, p.working);
		await waitFor(() => f.live(id)?.status === 'running');
		const call = await f.driver.startTool(id, 'shell');
		await waitFor(() => f.live(id)?.activity.tool?.name === 'shell');
		await f.driver.finishTool(id, call);
		await f.driver.reply(id);
		t.osc(7501, p.cleared);
		// Still busy in the database: the child record alone does not make it idle.
		await sleep(60);
		assert.equal(f.live(id)?.status, 'running');
		await f.driver.endTurn(id);
		await waitFor(() => f.live(id)?.status === 'idle');
		assert.equal(f.live(id)?.activity.lastTurn, 'completed');
		assert.equal(ends.length, 1);

		await f.driver.startTurn(id, 'second');
		t.osc(7501, p.working);
		await waitFor(() => f.live(id)?.status === 'running');
		await f.driver.reply(id);
		await f.driver.endTurn(id, 'interrupted');
		t.osc(7501, p.cleared);
		await waitFor(() => f.live(id)?.activity.lastTurn === 'interrupted');
		await waitFor(() => f.live(id)?.status === 'idle');
		assert.equal(ends.length, 2);
		assert.ok(tools.includes('shell'));
		assert.deepEqual(f.events, [`create:${id}`]);
		assert.deepEqual(f.errors, []);
	} finally {
		await f.cleanup();
	}
});

test('blocked records report waiting with their kind', { skip }, async () => {
	const f = await fixture();
	try {
		const id = await f.driver.createSession();
		await f.driver.startTurn(id);
		await f.aya.start();
		const t = f.aya.terminals.attach({ id: 't1', pid: SHELL });
		const p = f.driver.payloads(id);
		t.osc(7501, p.blocked('permission'));
		await waitFor(() => f.live(id)?.status === 'waiting');
		assert.equal(f.live(id)?.waitingFor, 'permission');
		t.osc(7501, p.blocked('question'));
		await waitFor(() => f.live(id)?.waitingFor === 'question');
		t.osc(7501, p.blocked('auth'));
		await waitFor(() => f.live(id)?.waitingFor === 'auth');
		t.osc(7501, `state=blocked:kind=something-new:id=${id}:app=opencode`);
		await waitFor(() => f.live(id)?.waitingFor === 'input');
		t.osc(7501, p.blocked('question'));
		await waitFor(() => f.live(id)?.waitingFor === 'question');
		t.osc(7501, `state=blocked:id=${id}:app=opencode`);
		await waitFor(() => f.live(id)?.waitingFor === 'input');
		t.osc(7501, p.working);
		await waitFor(() => f.live(id)?.status === 'running');
		assert.equal(f.live(id)?.waitingFor, undefined);
	} finally {
		await f.cleanup();
	}
});

test('a record ahead of the database is held until the session is written', { skip }, async () => {
	const f = await fixture();
	try {
		await f.aya.start();
		const id = 'ses_aheadOfTheDatabase000001';
		const t = f.aya.terminals.attach({ id: 't1', pid: SHELL });
		t.osc(7501, f.driver.payloads(id).working);
		await sleep(60);
		assert.equal(f.aya.running().length, 0);
		await f.driver.createSession({ id });
		const s = await waitFor(() => f.live(id));
		assert.equal(s.terminalId, 't1');
	} finally {
		await f.cleanup();
	}
});

test('the database created after start is read on its notification', { skip }, async () => {
	const f = await fixture({ init: false });
	try {
		await f.aya.start();
		const id = 'ses_createdLater00000000001';
		f.aya.terminals.attach({ id: 't1', pid: SHELL }).osc(7501, f.driver.payloads(id).working);
		await sleep(60);
		assert.deepEqual(f.errors, []);
		await f.driver.createSession({ id });
		await waitFor(() => f.live(id));
		assert.deepEqual(f.errors, []);
	} finally {
		await f.cleanup();
	}
});

test('hashed ids bind the session they name', { skip }, async () => {
	const f = await fixture();
	try {
		const id = 'imported session/with an id OpenCode would hash';
		await f.driver.createSession({ id });
		await f.aya.start();
		const record = f.driver.recordId(id);
		assert.match(record, /^ses_[0-9a-f]{16}$/);
		f.aya.terminals.attach({ id: 't1', pid: SHELL }).osc(7501, f.driver.payloads(id).working);
		const s = await waitFor(() => f.live(id));
		assert.equal(s.terminalId, 't1');
	} finally {
		await f.cleanup();
	}
});

test('only OpenCode records bind', { skip }, async () => {
	const f = await fixture();
	try {
		const a = await f.driver.createSession();
		const b = await f.driver.createSession();
		await f.aya.start();
		const t = f.aya.terminals.attach({ id: 't1', pid: SHELL });
		t.osc(7501, `state=working:id=${a}:app=codex`);
		t.osc(7501, `state=working:id=${b}`);
		await sleep(60);
		assert.equal(f.aya.running().length, 0);
		// A root record from OpenCode makes children without an app OpenCode's, never
		// a child that named another app.
		t.osc(7501, 'state=working:app=opencode');
		await waitFor(() => f.live(b));
		await sleep(60);
		assert.equal(f.live(a), undefined);
		t.osc(7501, `state=blocked:id=${a}:app=codex`);
		await sleep(60);
		assert.equal(f.live(a), undefined);
	} finally {
		await f.cleanup();
	}
});

test('hints attached before start bind during catch-up, idle sessions included', {
	skip,
}, async () => {
	const f = await fixture();
	try {
		const id = await f.driver.createSession();
		await f.driver.runTurn(id);
		const t = f.aya.terminals.attach({ id: 't1', pid: SHELL });
		for (const payload of f.driver.payloads(id).turn) t.osc(7501, payload);
		let catchUp: boolean | undefined;
		f.aya.on('session:create', (_s, meta) => {
			catchUp = meta.catchUp;
		});
		await f.aya.start();
		const s = f.live(id);
		assert.equal(s?.status, 'idle');
		assert.equal(s?.pid, TUI);
		assert.equal(s?.activity.lastTurn, 'completed');
		assert.equal(catchUp, true);
	} finally {
		await f.cleanup();
	}
});

test('the first binding wins; the other terminal takes over when it closes', { skip }, async () => {
	const f = await fixture();
	try {
		const id = await f.driver.createSession();
		f.driver.processes.tui(601, 'pts/4', 600);
		await f.aya.start();
		const t1 = f.aya.terminals.attach({ id: 't1', pid: SHELL });
		const t2 = f.aya.terminals.attach({ id: 't2', pid: 600 });
		t1.osc(7501, f.driver.payloads(id).working);
		await waitFor(() => f.live(id));
		t2.osc(7501, f.driver.payloads(id).working);
		await sleep(60);
		assert.equal(f.live(id)?.terminalId, 't1');
		t1.close();
		await waitFor(() => f.live(id)?.terminalId === 't2');
		assert.equal(f.live(id)?.pid, 601);
		assert.deepEqual(f.events, [`create:${id}`, `close:${id}`, `open:${id}`]);
	} finally {
		await f.cleanup();
	}
});

test('pid: absent with two TUIs on one tty or no shell pid, never the daemon', {
	skip,
}, async () => {
	const f = await fixture();
	try {
		const a = await f.driver.createSession();
		const b = await f.driver.createSession();
		f.driver.processes.tui(701, 'pts/7', 700);
		f.driver.processes.tui(702, 'pts/7');
		await f.aya.start();
		f.aya.terminals.attach({ id: 't7', pid: 700 }).osc(7501, f.driver.payloads(a).working);
		f.aya.terminals.attach({ id: 'tx' }).osc(7501, f.driver.payloads(b).working);
		const sa = await waitFor(() => f.live(a));
		const sb = await waitFor(() => f.live(b));
		assert.equal(sa.pid, undefined);
		assert.equal(sa.terminalId, 't7');
		assert.equal('pid' in sa, false);
		assert.equal(sb.pid, undefined);
		assert.equal(sb.terminalId, 'tx');
	} finally {
		await f.cleanup();
	}
});

test('close: root clear, handle close and pid exit; a stale record does not rebind', {
	skip,
}, async () => {
	const f = await fixture();
	try {
		const a = await f.driver.createSession();
		const b = await f.driver.createSession();
		await f.aya.start();
		const t = f.aya.terminals.attach({ id: 't1', pid: SHELL });
		t.osc(7501, f.driver.payloads(a).working);
		t.osc(7501, f.driver.payloads(b).working);
		await waitFor(() => f.live(a) && f.live(b));
		// Sessions a TUI switched away from stay live; the program exiting closes them all.
		t.osc(7501, f.driver.payloads(a).cleared);
		await sleep(30);
		assert.ok(f.live(a));
		t.osc(7501, 'state=clear');
		await waitFor(() => f.aya.running().length === 0);
		const closed = (await f.aya.get(a)) as Session;
		assert.equal('pid' in closed, false);
		assert.equal('terminalId' in closed, false);

		t.osc(7501, f.driver.payloads(a).working);
		await waitFor(() => f.live(a));
		t.close();
		await waitFor(() => !f.live(a));

		const t2 = f.aya.terminals.attach({ id: 't2', pid: SHELL });
		t2.osc(7501, f.driver.payloads(a).working);
		await waitFor(() => f.live(a)?.pid === TUI);
		f.driver.processes.exit(TUI);
		await waitFor(() => !f.live(a));
		await f.driver.startTurn(a);
		await sleep(80);
		assert.equal(f.live(a), undefined, 'a database change does not rebind a closed session');
		f.driver.processes.tui(502, 'pts/3', SHELL);
		t2.osc(7501, f.driver.payloads(a).working);
		await waitFor(() => f.live(a)?.pid === 502);
		assert.deepEqual(f.errors, []);
	} finally {
		await f.cleanup();
	}
});

test('without process watching, revalidate re-checks the pid', { skip }, async () => {
	let fake: ReturnType<typeof createOpenCodeFixtureDriver>['processes'] | undefined;
	const processes: Processes = {
		info: (pid) => (fake as Processes).info(pid),
		watch: () => 'unsupported',
		holders: (path) => (fake as Processes).holders?.(path) ?? Promise.resolve([]),
		tty: (pid) => (fake as Processes).tty?.(pid) ?? Promise.resolve(undefined),
	};
	const f = await fixture({ processes });
	fake = f.driver.processes;
	try {
		const id = await f.driver.createSession();
		await f.aya.start();
		f.aya.terminals.attach({ id: 't1', pid: SHELL }).osc(7501, f.driver.payloads(id).working);
		await waitFor(() => f.live(id)?.pid === TUI);
		f.driver.processes.exit(TUI);
		await f.aya.reconcile(999);
		assert.ok(f.live(id));
		await f.aya.reconcile(TUI);
		assert.equal(f.live(id), undefined);
	} finally {
		await f.cleanup();
	}
});

test('title and model changes update the live session', { skip }, async () => {
	const f = await fixture();
	try {
		const id = await f.driver.createSession({ title: 'New session - x' });
		await f.aya.start();
		f.aya.terminals.attach({ id: 't1', pid: SHELL }).osc(7501, f.driver.payloads(id).working);
		await waitFor(() => f.live(id));
		await f.driver.setTitle(id, 'Better title');
		await waitFor(() => f.live(id)?.title === 'Better title');
		await f.driver.setModel(id, { id: 'other', providerID: 'p' });
		await waitFor(() => f.live(id)?.model === 'p/other');
	} finally {
		await f.cleanup();
	}
});

test('no timers while idle', { skip }, async () => {
	const f = await fixture();
	try {
		const id = await f.driver.createSession();
		await f.driver.runTurn(id);
		await f.aya.start();
		const t = f.aya.terminals.attach({ id: 't1', pid: SHELL });
		for (const payload of f.driver.payloads(id).turn) t.osc(7501, payload);
		await waitFor(() => f.live(id)?.status === 'idle');
		await sleep(100);
		const guard = installTimerGuard();
		try {
			await new Promise((resolve) => realSetTimeout(resolve, 100));
			guard.assertIdle();
		} finally {
			guard.restore();
		}
	} finally {
		await f.cleanup();
	}
});

test('a failing query is a provider error; the record is retried on the next notification', {
	skip,
}, async () => {
	let failing = true;
	const flaky: Sqlite = {
		query(path, sql, params) {
			if (failing && sql.includes('FROM session_message'))
				return Promise.reject(new Error('SQLITE_BUSY: database is locked'));
			return (sqlite as Sqlite).query(path, sql, params);
		},
	};
	const f = await fixture({ sqlite: flaky });
	try {
		const id = await f.driver.createSession();
		await f.aya.start();
		f.aya.terminals.attach({ id: 't1', pid: SHELL }).osc(7501, f.driver.payloads(id).working);
		await waitFor(() => f.errors.length >= 1);
		const error = f.errors[0] as { source: string; provider: string };
		assert.equal(error.source, 'provider');
		assert.equal(error.provider, 'opencode');
		assert.equal(f.live(id), undefined);
		failing = false;
		await f.driver.startTurn(id);
		const s = await waitFor(() => f.live(id));
		assert.equal(s.terminalId, 't1');
		assert.deepEqual(f.events, [`create:${id}`]);
	} finally {
		await f.cleanup();
	}
});

test('a hashed id named before the database exists reports no error', { skip }, async () => {
	const f = await fixture({ init: false });
	try {
		await f.aya.start();
		const id = 'imported session/named before the database';
		f.aya.terminals.attach({ id: 't1', pid: SHELL }).osc(7501, f.driver.payloads(id).working);
		await sleep(60);
		assert.deepEqual(f.errors, []);
		await f.driver.createSession({ id });
		await waitFor(() => f.live(id));
		assert.deepEqual(f.errors, []);
	} finally {
		await f.cleanup();
	}
});

test('a terminal closed while a binding is being made binds nothing', { skip }, async () => {
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const slow: Sqlite = {
		async query(path, sql, params) {
			if (sql.includes('FROM session_message')) await gate;
			return (sqlite as Sqlite).query(path, sql, params);
		},
	};
	const f = await fixture({ sqlite: slow });
	try {
		const id = await f.driver.createSession();
		await f.aya.start();
		const t = f.aya.terminals.attach({ id: 't1', pid: SHELL });
		t.osc(7501, f.driver.payloads(id).working);
		await sleep(30);
		t.osc(7501, 'state=clear');
		release?.();
		await sleep(60);
		assert.deepEqual(f.events, []);
		assert.deepEqual(f.errors, []);
	} finally {
		release?.();
		await f.cleanup();
	}
});

test('a live failed turn reports failed with its error; a turn end from time_idle alone counts', {
	skip,
}, async () => {
	const f = await fixture();
	try {
		const id = await f.driver.createSession();
		await f.aya.start();
		const t = f.aya.terminals.attach({ id: 't1', pid: SHELL });
		await f.driver.startTurn(id);
		t.osc(7501, f.driver.payloads(id).working);
		await waitFor(() => f.live(id)?.status === 'running');
		await f.driver.failReply(id, 'provider exploded');
		await f.driver.endTurn(id, 'failed');
		await waitFor(() => f.live(id)?.activity.lastTurn === 'failed');
		assert.equal(f.live(id)?.activity.error, 'provider exploded');

		await f.driver.startTurn(id, 'again');
		await waitFor(() => f.live(id)?.activity.lastTurn === undefined);
		// OpenCode marks the session idle in session_v2 before (or without) its idle message.
		const { DatabaseSync } = (await import('node:sqlite' as string)) as {
			DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
		};
		const handle = new DatabaseSync(f.driver.db);
		const at = Date.now() + 1000;
		handle.exec(
			`UPDATE session_v2 SET time_idle = ${at}, idle_outcome = 'interrupted', time_updated = ${at} WHERE id = '${id}'`,
		);
		handle.close();
		t.osc(7501, f.driver.payloads(id).cleared);
		await waitFor(() => f.live(id)?.activity.lastTurn === 'interrupted');
		assert.equal(f.live(id)?.activity.lastTurnEndedAt, at);
		await waitFor(() => f.live(id)?.status === 'idle');
	} finally {
		await f.cleanup();
	}
});

test('a tool still running is not settled when a later message arrives', { skip }, async () => {
	const f = await fixture();
	try {
		const id = await f.driver.createSession();
		await f.aya.start();
		const t = f.aya.terminals.attach({ id: 't1', pid: SHELL });
		await f.driver.startTurn(id);
		t.osc(7501, f.driver.payloads(id).working);
		await waitFor(() => f.live(id));
		const call = await f.driver.startTool(id, 'shell');
		await waitFor(() => f.live(id)?.activity.tool?.id === call);
		// A queued prompt lands after the tool's message while the tool still runs.
		await f.driver.reply(id, 'meanwhile');
		await sleep(60);
		await f.driver.finishTool(id, call);
		await waitFor(() => f.live(id)?.activity.tool === undefined);
		const session = (await f.aya.get(id)) as Session;
		const kinds: string[] = [];
		for await (const turn of session.transcript()) kinds.push(...turn.events.map((e) => e.kind));
		assert.deepEqual(kinds, ['user', 'tool', 'tool-result', 'assistant']);
	} finally {
		await f.cleanup();
	}
});

test('pid exit hands the session to another terminal naming it', { skip }, async () => {
	const f = await fixture();
	try {
		const id = await f.driver.createSession();
		f.driver.processes.tui(601, 'pts/4', 600);
		await f.aya.start();
		f.aya.terminals.attach({ id: 't1', pid: SHELL }).osc(7501, f.driver.payloads(id).working);
		await waitFor(() => f.live(id)?.pid === TUI);
		f.aya.terminals.attach({ id: 't2', pid: 600 }).osc(7501, f.driver.payloads(id).working);
		await sleep(60);
		f.driver.processes.exit(TUI);
		await waitFor(() => f.live(id)?.terminalId === 't2');
		assert.equal(f.live(id)?.pid, 601);
		assert.deepEqual(f.events, [`create:${id}`, `close:${id}`, `open:${id}`]);
	} finally {
		await f.cleanup();
	}
});

test('revalidate closes a session whose pid was reused', { skip }, async () => {
	let fake: ReturnType<typeof createOpenCodeFixtureDriver>['processes'] | undefined;
	let startTime = 1;
	const processes: Processes = {
		info: async (pid) => ({ ...(await (fake as Processes).info(pid)), startTime }),
		watch: () => 'unsupported',
		holders: (path) => (fake as Processes).holders?.(path) ?? Promise.resolve([]),
		tty: (pid) => (fake as Processes).tty?.(pid) ?? Promise.resolve(undefined),
	};
	const f = await fixture({ processes });
	fake = f.driver.processes;
	try {
		const id = await f.driver.createSession();
		await f.aya.start();
		f.aya.terminals.attach({ id: 't1', pid: SHELL }).osc(7501, f.driver.payloads(id).working);
		await waitFor(() => f.live(id)?.pid === TUI);
		await f.aya.reconcile(TUI);
		assert.ok(f.live(id));
		startTime = 2;
		await f.aya.reconcile(TUI);
		assert.equal(f.live(id), undefined);
	} finally {
		await f.cleanup();
	}
});

test('inspect yields nothing for a subagent id or a child session', { skip }, async () => {
	const f = await fixture();
	try {
		const root = await f.driver.createSession();
		await f.driver.runTurn(root);
		const child = await f.driver.createSession({ parentId: root });
		await f.driver.runTurn(child);
		const provider = opencode({ dataDir: f.dataDir });
		const ctx = { fs: createLocalFs(), sqlite: sqlite as Sqlite };
		const collect = async (iter: AsyncIterable<unknown> | unknown[]) => {
			const out: unknown[] = [];
			for await (const e of iter) out.push(e);
			return out;
		};
		assert.equal((await collect(provider.inspect?.(ctx, root) ?? [])).length, 5);
		assert.deepEqual(
			await collect(provider.inspect?.({ ...ctx, subagentId: child }, root) ?? []),
			[],
		);
		assert.deepEqual(await collect(provider.inspect?.(ctx, child) ?? []), []);
	} finally {
		await f.cleanup();
	}
});
