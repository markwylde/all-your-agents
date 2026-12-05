import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeStatusRecord } from '../../src/core/terminals.js';
import { installTimerGuard } from '../../src/helpers/no-timers.js';
import type { Processes } from '../../src/helpers/types.js';
import type { Session, TerminalEvent } from '../../src/index.js';
import { AllYourAgents } from '../../src/index.js';
import type { Provider, WatchContext } from '../../src/provider.js';

const processes: Processes = {
	info: async () => ({ alive: true }),
	watch: () => 'unsupported',
};

function listening(id = 'mem', onEvent?: (event: TerminalEvent, ctx: WatchContext) => void) {
	const events: TerminalEvent[] = [];
	let unsubscribe: (() => void) | undefined;
	const provider: Provider = {
		id,
		harness: 'Memory',
		watch(ctx) {
			unsubscribe = ctx.terminals.subscribe((event) => {
				events.push(event);
				onEvent?.(event, ctx);
			});
			return () => unsubscribe?.();
		},
	};
	return { provider, events };
}

test('decodes every state, and the root record has no id', () => {
	for (const state of ['idle', 'working', 'done', 'blocked', 'error', 'clear'] as const)
		assert.deepEqual(decodeStatusRecord(`state=${state}:app=opencode`), {
			state,
			app: 'opencode',
		});
	assert.deepEqual(
		decodeStatusRecord('state=blocked:kind=permission:progress=40:id=ses_1:app=opencode'),
		{ state: 'blocked', kind: 'permission', progress: 40, id: 'ses_1', app: 'opencode' },
	);
	assert.deepEqual(decodeStatusRecord('state=clear:id=ses_1'), { state: 'clear', id: 'ses_1' });
});

test('splits each pair at its first =, and keeps id, app and kind as given', () => {
	assert.deepEqual(decodeStatusRecord('state=working:id=a=b:app=x=y:kind=k=1'), {
		state: 'working',
		id: 'a=b',
		app: 'x=y',
		kind: 'k=1',
	});
});

test('malformed payloads produce no record', () => {
	for (const payload of [
		'',
		'app=opencode',
		'state=',
		'state=busy:id=ses_1',
		'state=working:id=',
		'state=working:id=:app=opencode',
		'?',
		'?state=working',
		`state=working:id=ses_1:msg=${'A'.repeat(4096)}`,
	])
		assert.equal(decodeStatusRecord(payload), undefined, payload);
	assert.ok(decodeStatusRecord(`state=idle:x=${'a'.repeat(4096 - 'state=idle:x='.length)}`));
	// The limit is in bytes: multi-byte characters count for more than one.
	assert.equal(decodeStatusRecord(`state=idle:x=${'é'.repeat(2045)}`), undefined);
});

test('title and msg are strict base64 of UTF-8; a bad field alone is dropped', () => {
	assert.equal(
		decodeStatusRecord('state=working:id=ses_1:app=opencode:title=SGVsbG8=')?.title,
		'Hello',
	);
	assert.deepEqual(decodeStatusRecord('state=working:id=ses_1:title=%%%'), {
		state: 'working',
		id: 'ses_1',
	});
	assert.deepEqual(decodeStatusRecord('state=working:msg=SGVsbG8'), { state: 'working' });
	assert.deepEqual(decodeStatusRecord('state=working:title=SGVs bG8='), { state: 'working' });
	// 0xff is not UTF-8.
	assert.deepEqual(decodeStatusRecord('state=working:title=/w==:msg=w6k='), {
		state: 'working',
		msg: 'é',
	});
	assert.equal(decodeStatusRecord('state=idle:title=')?.title, '');
});

test('a record reaches every subscribed provider once, with its terminal', async () => {
	const a = listening('a');
	const b = listening('b');
	const aya = AllYourAgents({ providers: [a.provider, b.provider], processes, sqlite: false });
	await aya.start();
	const t = aya.terminals.attach({ id: 't1', pid: 4242 });
	t.osc(7501, 'state=working:id=ses_1:app=opencode');
	const expected = { terminalId: 't1', pid: 4242, state: 'working', id: 'ses_1', app: 'opencode' };
	assert.deepEqual(a.events, [expected]);
	assert.deepEqual(b.events, [expected]);
	t.osc('7501', 'state=idle:app=opencode');
	assert.equal(a.events.length, 2);
	await aya.stop();
});

test('other codes, queries and malformed payloads reach nobody and never throw', async () => {
	const a = listening();
	const aya = AllYourAgents({ providers: [a.provider], processes, sqlite: false });
	await aya.start();
	const t = aya.terminals.attach({ id: 't1' });
	t.osc(9, '4;3');
	t.osc(7501, '?');
	t.osc(7501, 'nonsense');
	t.osc(7501, undefined as unknown as string);
	t.osc(Number.NaN, 'state=idle');
	assert.deepEqual(a.events, []);
	t.osc(7501, 'state=idle');
	assert.deepEqual(a.events, [{ terminalId: 't1', state: 'idle' }]);
	await aya.stop();
});

test('attach needs a non-empty id; a bad pid is left out', () => {
	const aya = AllYourAgents({ providers: [], processes, sqlite: false });
	assert.throws(() => aya.terminals.attach({ id: '' }), TypeError);
	assert.throws(() => aya.terminals.attach({} as { id: string }), TypeError);
	const a = listening();
	const aya2 = AllYourAgents({ providers: [a.provider], processes, sqlite: false });
	aya2.terminals.attach({ id: 't', pid: -1 }).osc(7501, 'state=idle');
	return aya2.start().then(async () => {
		assert.deepEqual(a.events, [{ terminalId: 't', state: 'idle' }]);
		await aya2.stop();
	});
});

test('hints given before start are delivered when providers subscribe', async () => {
	const a = listening();
	const aya = AllYourAgents({ providers: [a.provider], processes, sqlite: false });
	const t = aya.terminals.attach({ id: 't1', pid: 10 });
	t.osc(7501, 'state=working:app=opencode');
	t.osc(7501, 'state=working:id=ses_1:app=opencode');
	await aya.start();
	assert.deepEqual(a.events, [
		{ terminalId: 't1', pid: 10, state: 'working', app: 'opencode' },
		{ terminalId: 't1', pid: 10, state: 'working', id: 'ses_1', app: 'opencode' },
	]);
	await aya.stop();
});

test('a closed handle sends one close notice and then does nothing', async () => {
	const a = listening();
	const aya = AllYourAgents({ providers: [a.provider], processes, sqlite: false });
	await aya.start();
	const t = aya.terminals.attach({ id: 't1', pid: 10 });
	t.close();
	t.close();
	t.osc(7501, 'state=idle');
	assert.deepEqual(a.events, [{ terminalId: 't1', pid: 10, closed: true }]);
	await aya.stop();
});

test('attaching an attached id closes the earlier handle first, with fresh state', async () => {
	const a = listening();
	const aya = AllYourAgents({ providers: [a.provider], processes, sqlite: false });
	await aya.start();
	const first = aya.terminals.attach({ id: 't1', pid: 10 });
	first.osc(7501, 'state=working:id=ses_1');
	const second = aya.terminals.attach({ id: 't1', pid: 11 });
	second.osc(7501, 'state=idle');
	first.osc(7501, 'state=error');
	first.close();
	assert.deepEqual(a.events, [
		{ terminalId: 't1', pid: 10, state: 'working', id: 'ses_1' },
		{ terminalId: 't1', pid: 10, closed: true },
		{ terminalId: 't1', pid: 11, state: 'idle' },
	]);
	const late = listening();
	const aya2 = AllYourAgents({ providers: [late.provider], processes, sqlite: false });
	aya2.terminals.attach({ id: 't1' }).osc(7501, 'state=working:id=old');
	aya2.terminals.attach({ id: 't1' }).osc(7501, 'state=idle');
	await aya2.start();
	assert.deepEqual(late.events, [{ terminalId: 't1', state: 'idle' }]);
	await aya.stop();
	await aya2.stop();
});

test('replay: root first, then children by update, cleared children kept', async () => {
	const aya = AllYourAgents({ providers: [], processes, sqlite: false });
	const t = aya.terminals.attach({ id: 't1' });
	t.osc(7501, 'state=working:id=a:app=opencode');
	t.osc(7501, 'state=working:id=b:app=opencode');
	t.osc(7501, 'state=clear:id=a');
	t.osc(7501, 'state=idle:app=opencode');
	const a = listening();
	const aya2 = AllYourAgents({ providers: [a.provider], processes, sqlite: false });
	// Same state, different instance: replay order is what a late provider sees.
	const t2 = aya2.terminals.attach({ id: 't1' });
	for (const p of [
		'state=working:id=a:app=opencode',
		'state=working:id=b:app=opencode',
		'state=clear:id=a',
		'state=idle:app=opencode',
	])
		t2.osc(7501, p);
	await aya2.start();
	assert.deepEqual(a.events, [
		{ terminalId: 't1', state: 'idle', app: 'opencode' },
		{ terminalId: 't1', state: 'working', id: 'b', app: 'opencode' },
		{ terminalId: 't1', state: 'clear', id: 'a' },
	]);
	await aya2.stop();
	void t;
});

test('a root clear leaves only that root record in replay', async () => {
	const a = listening();
	const aya = AllYourAgents({ providers: [a.provider], processes, sqlite: false });
	const t = aya.terminals.attach({ id: 't1' });
	t.osc(7501, 'state=working:id=a:app=opencode');
	t.osc(7501, 'state=blocked:id=b:app=opencode');
	t.osc(7501, 'state=clear');
	await aya.start();
	assert.deepEqual(a.events, [{ terminalId: 't1', state: 'clear' }]);
	await aya.stop();
});

test('replay keeps the 64 most recently updated child ids', async () => {
	const a = listening();
	const aya = AllYourAgents({ providers: [a.provider], processes, sqlite: false });
	const t = aya.terminals.attach({ id: 't1' });
	for (let i = 0; i < 100; i++) t.osc(7501, `state=working:id=s${i}`);
	t.osc(7501, 'state=clear:id=s40');
	await aya.start();
	const ids = a.events.map((e) => ('id' in e ? e.id : undefined));
	assert.equal(ids.length, 64);
	const kept = [...Array(64)].map((_, i) => `s${i + 36}`).filter((id) => id !== 's40');
	assert.deepEqual(ids, [...kept, 's40']);
	assert.ok(!ids.includes('s35'));
	await aya.stop();
});

test('a late subscriber receives replay before later records', async () => {
	let ctx: WatchContext | undefined;
	const provider: Provider = {
		id: 'late',
		harness: 'Memory',
		watch(c) {
			ctx = c;
			return () => {};
		},
	};
	const aya = AllYourAgents({ providers: [provider], processes, sqlite: false });
	await aya.start();
	const t = aya.terminals.attach({ id: 't1' });
	t.osc(7501, 'state=working:id=ses_1');
	const got: TerminalEvent[] = [];
	const unsubscribe = ctx?.terminals.subscribe((event) => {
		got.push(event);
		if (got.length === 1) t.osc(7501, 'state=clear:id=ses_1');
	});
	t.osc(7501, 'state=idle');
	unsubscribe?.();
	t.osc(7501, 'state=clear');
	assert.deepEqual(got, [
		{ terminalId: 't1', state: 'working', id: 'ses_1' },
		{ terminalId: 't1', state: 'clear', id: 'ses_1' },
		{ terminalId: 't1', state: 'idle' },
	]);
	await aya.stop();
});

test('a throwing terminal listener is a provider error; others still receive the record', async () => {
	const bad = listening('bad', () => {
		throw new Error('boom');
	});
	const good = listening('good');
	const aya = AllYourAgents({ providers: [bad.provider, good.provider], processes, sqlite: false });
	const errors: unknown[] = [];
	aya.on('error', (e) => errors.push(e));
	await aya.start();
	aya.terminals.attach({ id: 't1' }).osc(7501, 'state=working:id=ses_1');
	assert.equal(good.events.length, 1);
	assert.equal(errors.length, 1);
	assert.deepEqual(
		errors.map((e) => (e as { source: string; provider: string }).provider),
		['bad'],
	);
	await aya.stop();
});

test('stop forgets every terminal and ignores old handles', async () => {
	const a = listening();
	const aya = AllYourAgents({ providers: [a.provider], processes, sqlite: false });
	const t = aya.terminals.attach({ id: 't1' });
	t.osc(7501, 'state=working:id=ses_1');
	await aya.start();
	await aya.stop();
	t.osc(7501, 'state=idle');
	t.close();
	a.events.length = 0;
	await aya.start();
	assert.deepEqual(a.events, []);
	const fresh = aya.terminals.attach({ id: 't1' });
	fresh.osc(7501, 'state=idle');
	assert.deepEqual(a.events, [{ terminalId: 't1', state: 'idle' }]);
	await aya.stop();
});

test('hints start no timer', async () => {
	const a = listening();
	const aya = AllYourAgents({ providers: [a.provider], processes, sqlite: false });
	await aya.start();
	const guard = installTimerGuard();
	try {
		const t = aya.terminals.attach({ id: 't1', pid: 1 });
		for (let i = 0; i < 10; i++) t.osc(7501, `state=working:id=s${i}:app=x`);
		t.osc(7501, 'state=clear');
		t.close();
		guard.assertIdle();
	} finally {
		guard.restore();
	}
	await aya.stop();
});

test('a terminal-bound session carries terminalId until it closes, same shape everywhere', async () => {
	let ctx: WatchContext | undefined;
	const provider: Provider = {
		id: 'mem',
		harness: 'Memory',
		watch(c) {
			ctx = c;
			c.terminals.subscribe((event) => {
				if ('closed' in event || event.id == null) return;
				c.emit('session:create', {
					id: event.id,
					harness: 'Memory',
					provider: 'mem',
					pid: 77,
					terminalId: event.terminalId,
					status: 'running',
				});
			});
			return () => {};
		},
		async *list() {
			yield { id: 'ses_1', harness: 'Memory', provider: 'mem', title: 'from disk' };
		},
	};
	const aya = AllYourAgents({ providers: [provider], processes, sqlite: false });
	let fromEvent: Session | undefined;
	aya.on('session:status', (s) => {
		fromEvent = s;
	});
	let closed: Session | undefined;
	aya.on('session:close', (s) => {
		closed = s;
	});
	await aya.start();
	aya.terminals.attach({ id: 't1', pid: 5 }).osc(7501, 'state=working:id=ses_1');
	assert.equal(fromEvent?.terminalId, 't1');
	const data = (s: Session | undefined) =>
		JSON.stringify(s, (_key, v) => (typeof v === 'function' ? undefined : v));
	const keys = (s: Session | undefined) => Object.keys(s ?? {}).sort();
	for (const s of [
		aya.running()[0],
		(await aya.sessions())[0],
		(await aya.sessions({ live: true }))[0],
		await aya.get('ses_1'),
	]) {
		assert.deepEqual(keys(s), keys(fromEvent));
		assert.equal(data(s), data(fromEvent));
	}
	ctx?.emit('session:close', { id: 'ses_1' });
	assert.equal(closed?.terminalId, undefined);
	assert.equal(closed?.pid, undefined);
	assert.equal('terminalId' in (closed ?? {}), false);
	assert.equal('terminalId' in ((await aya.get('ses_1')) ?? {}), false);
	await aya.stop();
});

test('progress is kept only as an integer from 0 to 100', () => {
	assert.equal(decodeStatusRecord('state=working:progress=0')?.progress, 0);
	assert.equal(decodeStatusRecord('state=working:progress=100')?.progress, 100);
	for (const bad of ['101', '-1', 'abc', '', '1.5', '0x10'])
		assert.deepEqual(
			decodeStatusRecord(`state=working:progress=${bad}`),
			{ state: 'working' },
			bad,
		);
});

test('stop before start forgets attached terminals', async () => {
	const a = listening();
	const aya = AllYourAgents({ providers: [a.provider], processes, sqlite: false });
	const t = aya.terminals.attach({ id: 't1' });
	t.osc(7501, 'state=working:id=ses_1');
	await aya.stop();
	t.osc(7501, 'state=idle');
	await aya.start();
	assert.deepEqual(a.events, []);
	await aya.stop();
});

test('replay holds back records a listener causes until the replay is done', async () => {
	const got: TerminalEvent[] = [];
	let ctx: WatchContext | undefined;
	const provider: Provider = {
		id: 'p',
		harness: 'Memory',
		watch(c) {
			ctx = c;
			return () => {};
		},
	};
	const aya2 = AllYourAgents({ providers: [provider], processes, sqlite: false });
	const t2 = aya2.terminals.attach({ id: 't1' });
	for (const p of ['state=working:app=x', 'state=working:id=a', 'state=working:id=b'])
		t2.osc(7501, p);
	await aya2.start();
	ctx?.terminals.subscribe((event) => {
		got.push(event);
		if (got.length === 1) t2.osc(7501, 'state=done:id=c');
	});
	assert.deepEqual(
		got.map((e) => ('closed' in e ? 'closed' : `${e.state}:${e.id ?? ''}`)),
		['working:', 'working:a', 'working:b', 'done:c'],
	);
	await aya2.stop();
});

test('a terminal closed during replay gets no more replayed records, then its close notice', async () => {
	let ctx: WatchContext | undefined;
	const provider: Provider = {
		id: 'p',
		harness: 'Memory',
		watch(c) {
			ctx = c;
			return () => {};
		},
	};
	const aya = AllYourAgents({ providers: [provider], processes, sqlite: false });
	const t1 = aya.terminals.attach({ id: 't1' });
	t1.osc(7501, 'state=working:id=a');
	t1.osc(7501, 'state=working:id=b');
	const t2 = aya.terminals.attach({ id: 't2' });
	t2.osc(7501, 'state=working:id=c');
	await aya.start();
	const got: string[] = [];
	ctx?.terminals.subscribe((event) => {
		got.push('closed' in event ? `${event.terminalId}:closed` : `${event.terminalId}:${event.id}`);
		if (got.length === 1) t1.close();
	});
	assert.deepEqual(got, ['t1:a', 't2:c', 't1:closed']);
	await aya.stop();
});
