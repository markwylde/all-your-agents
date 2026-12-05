import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLocalFs } from '../../../src/helpers/fs.js';
import { createLocalSqlite } from '../../../src/helpers/sqlite.js';
import {
	cursor,
	messages,
	modelOf,
	pathsOf,
	readNew,
	recordIdOf,
	resolveRecordId,
	sessions,
} from '../../../src/providers/opencode/data.js';
import { createOpenCodeFixtureDriver } from '../../../src/testing/index.js';

const sqlite = await createLocalSqlite();
const skip = sqlite ? false : 'this Node has no built-in SQLite';

function withEnv(env: Record<string, string | undefined>, fn: () => void): void {
	const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
	try {
		for (const [k, v] of Object.entries(env)) {
			if (v == null) delete process.env[k];
			else process.env[k] = v;
		}
		fn();
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v == null) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

test('database path: $OPENCODE_DB, then dataDir, then XDG, then ~/.local/share', () => {
	withEnv({ OPENCODE_DB: undefined, XDG_DATA_HOME: undefined }, () => {
		assert.deepEqual(pathsOf(), {
			db: join(homedir(), '.local/share/opencode/opencode.db'),
			log: join(homedir(), '.local/share/opencode/log/opencode.log'),
		});
		assert.equal(pathsOf('/d').db, '/d/opencode.db');
	});
	withEnv({ OPENCODE_DB: undefined, XDG_DATA_HOME: '/xdg' }, () => {
		assert.equal(pathsOf().db, '/xdg/opencode/opencode.db');
		assert.equal(pathsOf('/d').db, '/d/opencode.db');
	});
	withEnv({ OPENCODE_DB: undefined, XDG_DATA_HOME: 'relative' }, () => {
		assert.equal(pathsOf().db, join(homedir(), '.local/share/opencode/opencode.db'));
	});
	withEnv({ OPENCODE_DB: '/elsewhere/oc.db', XDG_DATA_HOME: '/xdg' }, () => {
		assert.deepEqual(pathsOf('/d'), { db: '/elsewhere/oc.db', log: '/elsewhere/log/opencode.log' });
	});
	withEnv({ OPENCODE_DB: 'other.db', XDG_DATA_HOME: '/xdg' }, () => {
		assert.equal(pathsOf().db, '/xdg/opencode/other.db');
	});
});

test('record ids: valid ids as given, others hashed as OpenCode does', () => {
	assert.equal(recordIdOf('ses_db7e8a82effef2IlIhkQuUPfUc'), 'ses_db7e8a82effef2IlIhkQuUPfUc');
	// sha256('imported/session id') begins 4ac0…; only its first 16 hex characters are kept.
	const hashed = recordIdOf('imported/session id');
	assert.match(hashed, /^ses_[0-9a-f]{16}$/);
	assert.equal(recordIdOf('x'.repeat(33)).length, 20);
	assert.equal(recordIdOf('x'.repeat(32)), 'x'.repeat(32));
});

test('model names are provider/model', () => {
	assert.equal(
		modelOf('{"id":"deepseek/v4","providerID":"openrouter","variant":"high"}'),
		'openrouter/deepseek/v4',
	);
	assert.equal(modelOf('{"id":"m"}'), 'm');
	assert.equal(modelOf('not json'), undefined);
	assert.equal(modelOf(null), undefined);
});

test('reads sessions, messages and parts written as OpenCode writes them', { skip }, async () => {
	const dataDir = await mkdtemp(join(tmpdir(), 'aya-oc-data-'));
	const driver = createOpenCodeFixtureDriver({ dataDir });
	const ctx = { fs: createLocalFs(), sqlite };
	try {
		assert.deepEqual(await sessions(ctx, driver.db), []);
		const a = await driver.createSession({ cwd: '/w/a', title: 'A' });
		const imported = 'imported/session id';
		await driver.createSession({ id: imported, cwd: '/w/b' });
		await driver.createSession({ parentId: a });
		const archived = await driver.createSession();
		await driver.archive(archived);
		assert.deepEqual(
			(await sessions(ctx, driver.db)).map((s) => s.id),
			[a, imported],
		);
		assert.equal((await resolveRecordId(ctx, driver.db, a))?.id, a);
		assert.equal((await resolveRecordId(ctx, driver.db, recordIdOf(imported)))?.id, imported);
		assert.equal(await resolveRecordId(ctx, driver.db, 'ses_0000000000000000'), undefined);

		await driver.startTurn(a, 'Hi');
		const call = await driver.startTool(a);
		const state = cursor();
		assert.deepEqual(
			(await readNew(ctx, driver.db, a, state)).map((e) => e.kind),
			['user', 'tool'],
		);
		assert.deepEqual(await readNew(ctx, driver.db, a, state), []);
		await driver.finishTool(a, call, { error: 'nope' });
		await driver.reply(a, 'Done');
		await driver.endTurn(a, 'interrupted');
		const later = await readNew(ctx, driver.db, a, state);
		assert.deepEqual(
			later.map((e) => e.kind),
			['tool-result', 'assistant', 'turn-end'],
		);
		assert.equal((later[0] as { isError?: boolean }).isError, true);
		assert.equal((later[2] as { outcome?: string }).outcome, 'interrupted');
		let count = 0;
		for await (const _ of messages(ctx, driver.db, a)) count++;
		assert.equal(count, 4);
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
});

test('messages from before parts were split out keep their content inline', async () => {
	const rows = new Map<string, Record<string, unknown>[]>([
		[
			'msg',
			[
				{
					id: 'm1',
					type: 'assistant',
					seq: 1,
					time_created: 5,
					data: JSON.stringify({
						time: { created: 5, completed: 6 },
						content: [
							{ type: 'reasoning', text: 'hmm' },
							{ type: 'text', text: 'inline' },
							{ type: 'tool', id: 'c1', name: 'shell', state: { status: 'completed' } },
						],
					}),
				},
			],
		],
	]);
	const fake = {
		fs: {
			...createLocalFs(),
			stat: async () => ({ size: 1, mtimeMs: 1, isFile: true, isDirectory: false }),
		},
		sqlite: {
			async query(_path: string, sql: string, params: unknown[] = []) {
				if (sql.includes('FROM session_message'))
					return (rows.get('msg') ?? []).filter((r) => Number(r.seq) > Number(params[1])) as never;
				return [];
			},
		},
	};
	const events = await readNew(fake, '/db', 's', cursor());
	assert.deepEqual(
		events.map((e) => e.kind),
		['assistant', 'tool', 'tool-result'],
	);
});
