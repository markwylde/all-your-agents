import { createHash, randomBytes } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Processes } from '../helpers/types.ts';

type Database = { exec(sql: string): void; close(): void };
type SqliteModule = { DatabaseSync: new (path: string) => Database };
/** Kept out of the import graph so the testing entry still loads on a Node without SQLite. */
const BUILT_IN = 'node:sqlite';
let sqliteModule: Promise<SqliteModule> | undefined;
const loadSqlite = (): Promise<SqliteModule> => {
	sqliteModule ??= (async () => {
		const emit = process.emitWarning;
		process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
			const text = typeof warning === 'string' ? warning : warning?.message;
			if (text?.includes('SQLite')) return;
			(emit as (...args: unknown[]) => void).call(process, warning, ...rest);
		}) as typeof process.emitWarning;
		try {
			return (await import(BUILT_IN)) as SqliteModule;
		} catch (error) {
			throw new Error('createOpenCodeFixtureDriver needs a Node with built-in node:sqlite', {
				cause: error,
			});
		} finally {
			process.emitWarning = emit;
		}
	})();
	return sqliteModule;
};

/** The tables and columns OpenCode 2.4.2 writes that the provider reads. */
const SCHEMA = `
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS session_v2 (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL, directory text NOT NULL, title text, version text NOT NULL, model text, time_created integer NOT NULL, time_updated integer NOT NULL, time_busy integer, time_idle integer, idle_outcome text, time_archived integer);
CREATE TABLE IF NOT EXISTS session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS session_message_session_seq_idx ON session_message (session_id, seq);
CREATE TABLE IF NOT EXISTS session_part (message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL, call_id text, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL, PRIMARY KEY (message_id, ordinal));
`;

const quote = (value: string | number | undefined | null): string =>
	value == null
		? 'NULL'
		: typeof value === 'number'
			? String(value)
			: `'${value.replaceAll("'", "''")}'`;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const randomId = (prefix: string): string =>
	`${prefix}_${[...randomBytes(26)].map((b) => ALPHABET[b % ALPHABET.length]).join('')}`;

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

/** The id OpenCode writes into an OSC 7501 record for session `id`. */
export function openCodeRecordId(id: string): string {
	return /^[A-Za-z0-9_.+-]{1,32}$/.test(id)
		? id
		: `ses_${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
}

export type OpenCodeModel = { id: string; providerID: string };

export type OpenCodeSessionOptions = {
	/** Defaults to a fresh `ses_…` id. */
	id?: string;
	cwd?: string;
	title?: string;
	model?: OpenCodeModel;
	/** Makes it a child session (a subagent), which the provider does not list. */
	parentId?: string;
};

/** OSC 7501 payloads (what follows `ESC ] 7501 ;`) OpenCode 2.4.2 writes for one session. */
export type OpenCodePayloads = {
	/** Root record: the TUI is idle. */
	idle: string;
	/** Root record: the TUI has a session working. */
	rootWorking: string;
	/** Child record: this session is working. Names the session. */
	working: string;
	/** Child record: this session waits on the user. */
	blocked(kind?: 'permission' | 'question' | 'auth'): string;
	/** Child record cleared: this session went idle again. */
	cleared: string;
	/** Root cleared: the TUI exited. */
	exit: string;
	/** One whole turn, in the order OpenCode writes it. */
	turn: string[];
};

type FakeProcesses = Processes & {
	/** A shell `shellPid` on terminal `tty` (`pts/3`), and an OpenCode TUI `pid` on it. */
	tui(pid: number, tty: string, shellPid?: number): void;
	/** A process that holds the log open on `tty` (or with no terminal, like the daemon). */
	holder(pid: number, tty?: string): void;
	/** The process ends: it no longer holds the log, and its exit watch fires. */
	exit(pid: number): void;
};

type Session = { id: string; seq: number; model: OpenCodeModel; tools: Map<string, ToolCall> };
type ToolCall = {
	messageId: string;
	ordinal: number;
	name: string;
	created: number;
	input: unknown;
};

/**
 * Writes what OpenCode 2.4.2's daemon writes to `<dataDir>/opencode.db`: `session_v2`
 * rows, `session_message` rows (`user`, `assistant`, `idle`) and `session_part` rows
 * (`text`, `tool`), and gives the OSC 7501 payloads its TUI writes to its terminal.
 *
 * The provider binds a session when an attached terminal passes a child record naming it,
 * and finds its pid as the one process on that terminal holding `log/opencode.log`. Unit
 * tests pass `driver.processes` and declare each TUI with `processes.tui(pid, tty, shellPid)`.
 * Against the real process probe, as an app's end-to-end tests run it, run something in the
 * terminal that holds `await driver.prepareLog()` open, for example
 * `sh -c 'exec 3>>"$0"; exec sleep 600' <log>`, and attach that terminal with its shell pid.
 *
 * Needs Node's built-in `node:sqlite`.
 */
export function createOpenCodeFixtureDriver(opts: { dataDir: string }) {
	const dataDir = opts.dataDir;
	const db = join(dataDir, 'opencode.db');
	const log = join(dataDir, 'log', 'opencode.log');
	const sessions = new Map<string, Session>();
	let last = 0;
	const now = (): number => {
		last = Math.max(Date.now(), last + 1);
		return last;
	};

	const write = async (sql: string): Promise<void> => {
		const { DatabaseSync } = await loadSqlite();
		await mkdir(dataDir, { recursive: true });
		const handle = new DatabaseSync(db);
		try {
			handle.exec(`${SCHEMA}BEGIN; ${sql} COMMIT;`);
		} finally {
			handle.close();
		}
	};

	const get = (id: string): Session => {
		const session = sessions.get(id);
		if (!session) throw new Error(`No fixture session ${id}`);
		return session;
	};

	const message = (
		session: Session,
		type: string,
		data: Record<string, unknown>,
		at: number,
		id = randomId('msg'),
	): string => {
		session.seq += 1;
		return `INSERT INTO session_message VALUES(${quote(id)}, ${quote(session.id)}, ${quote(type)}, ${session.seq}, ${at}, ${at}, ${quote(JSON.stringify(data))});`;
	};
	const part = (
		session: Session,
		messageId: string,
		ordinal: number,
		data: Record<string, unknown>,
		at: number,
	): string =>
		`INSERT OR REPLACE INTO session_part VALUES(${quote(messageId)}, ${quote(session.id)}, ${ordinal}, ${quote(String(data.type))}, ${quote(data.type === 'tool' ? String(data.id) : null)}, ${at}, ${at}, ${quote(JSON.stringify(data))});`;
	const touch = (id: string, at: number, extra = ''): string =>
		`UPDATE session_v2 SET time_updated = ${at}${extra} WHERE id = ${quote(id)};`;
	const assistantData = (session: Session, created: number, completed?: number) => ({
		time: completed != null ? { created, completed } : { created },
		agent: 'build',
		model: session.model,
		content: [],
		...(completed != null ? { finish: 'stop' } : {}),
	});

	const tty = new Map<number, string | undefined>();
	const holding = new Set<number>();
	const living = new Map<number, boolean>();
	const exits = new Map<number, Set<() => void>>();
	const processes: FakeProcesses = {
		async info(pid) {
			return { alive: living.get(pid) ?? true, startTime: 1 };
		},
		watch(pid, onExit) {
			const set = exits.get(pid) ?? new Set();
			set.add(onExit);
			exits.set(pid, set);
			return {
				stop() {
					exits.get(pid)?.delete(onExit);
				},
			};
		},
		async holders(path) {
			return path === log ? [...holding].filter((pid) => living.get(pid) !== false) : [];
		},
		async tty(pid) {
			return living.get(pid) === false ? undefined : tty.get(pid);
		},
		tui(pid, terminal, shellPid) {
			living.set(pid, true);
			tty.set(pid, terminal);
			holding.add(pid);
			if (shellPid != null) {
				living.set(shellPid, true);
				tty.set(shellPid, terminal);
			}
		},
		holder(pid, terminal) {
			living.set(pid, true);
			tty.set(pid, terminal);
			holding.add(pid);
		},
		exit(pid) {
			living.set(pid, false);
			holding.delete(pid);
			for (const onExit of [...(exits.get(pid) ?? [])]) onExit();
		},
	};

	const driver = {
		/** `<dataDir>/opencode.db`. */
		db,
		/** `<dataDir>/log/opencode.log`, which every OpenCode TUI holds open. */
		log,
		processes,
		/** Creates the log file and its directory, and returns its path. */
		async prepareLog(): Promise<string> {
			await mkdir(dirname(log), { recursive: true });
			await appendFile(log, '');
			return log;
		},
		/** Creates the database with no sessions, as the daemon does on first start. */
		async init(): Promise<void> {
			await write('');
		},
		/** A new root session with no messages. Returns its id. */
		async createSession(o: OpenCodeSessionOptions = {}): Promise<string> {
			const id = o.id ?? randomId('ses');
			const at = now();
			const model = o.model ?? { id: 'fixture-model', providerID: 'fixture' };
			sessions.set(id, { id, seq: 0, model, tools: new Map() });
			await write(
				`INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, model, time_created, time_updated) VALUES(${quote(id)}, 'global', ${quote(o.parentId)}, ${quote(id.slice(-8))}, ${quote(o.cwd ?? '/tmp/app')}, ${quote(o.title ?? `New session - ${new Date(at).toISOString()}`)}, '2.4.2', ${quote(JSON.stringify(model))}, ${at}, ${at});`,
			);
			return id;
		},
		/** The user sends a prompt: a `user` message, and the session goes busy. */
		async startTurn(id: string, text = 'Hello fixture'): Promise<void> {
			const session = get(id);
			const at = now();
			await write(
				`${message(session, 'user', { time: { created: at }, text, files: [], agents: [] }, at)} ${touch(id, at, `, time_busy = ${at}`)}`,
			);
		},
		/** A finished assistant reply with one text part. */
		async reply(id: string, text = 'Fixture reply'): Promise<void> {
			const session = get(id);
			const created = now();
			const completed = now();
			const messageId = randomId('msg');
			await write(
				`${message(session, 'assistant', assistantData(session, created, completed), created, messageId)} ${part(session, messageId, 0, { type: 'text', text }, created)} ${touch(id, completed)}`,
			);
		},
		/** An assistant message calling a tool, still running. Returns the call id. */
		async startTool(
			id: string,
			name = 'shell',
			input: unknown = { command: 'ls' },
		): Promise<string> {
			const session = get(id);
			const created = now();
			const messageId = randomId('msg');
			const callId = `call_${randomBytes(12).toString('hex')}`;
			session.tools.set(callId, { messageId, ordinal: 0, name, created, input });
			await write(
				`${message(session, 'assistant', assistantData(session, created), created, messageId)} ${part(
					session,
					messageId,
					0,
					{
						type: 'tool',
						id: callId,
						name,
						executed: false,
						state: { status: 'running', input },
						time: { created, ran: created },
					},
					created,
				)} ${touch(id, created)}`,
			);
			return callId;
		},
		/** The tool call finishes, and so does the message that made it. */
		async finishTool(id: string, callId: string, o: { error?: string } = {}): Promise<void> {
			const session = get(id);
			const call = session.tools.get(callId);
			if (!call) throw new Error(`No fixture tool call ${callId}`);
			const completed = now();
			const state = o.error
				? { status: 'error', input: call.input, error: { type: 'unknown', message: o.error } }
				: {
						status: 'completed',
						input: call.input,
						content: [{ type: 'text', text: 'fixture output' }],
					};
			const data = { ...assistantData(session, call.created, completed), finish: 'tool-calls' };
			await write(
				`${part(
					session,
					call.messageId,
					call.ordinal,
					{
						type: 'tool',
						id: callId,
						name: call.name,
						executed: false,
						state,
						time: { created: call.created, ran: call.created, completed },
					},
					call.created,
				)} UPDATE session_message SET data = ${quote(JSON.stringify(data))}, time_updated = ${completed} WHERE id = ${quote(call.messageId)}; ${touch(id, completed)}`,
			);
		},
		/** A reply that failed with a provider error. */
		async failReply(id: string, error = 'Fixture failure'): Promise<void> {
			const session = get(id);
			const created = now();
			await write(
				`${message(session, 'assistant', { ...assistantData(session, created, created), finish: 'error', error: { type: 'provider.error', message: error } }, created)} ${touch(id, created)}`,
			);
		},
		/** The turn ends: an `idle` message, `time_idle` and `idle_outcome`. */
		async endTurn(
			id: string,
			outcome: 'succeeded' | 'failed' | 'interrupted' = 'succeeded',
		): Promise<void> {
			const session = get(id);
			const at = now();
			await write(
				`${message(session, 'idle', { time: { created: at }, outcome }, at)} ${touch(id, at, `, time_idle = ${at}, idle_outcome = ${quote(outcome)}`)}`,
			);
		},
		/** A whole turn: prompt, a tool call, a reply, and its end. */
		async runTurn(
			id: string,
			o: { text?: string; tool?: boolean; outcome?: 'succeeded' | 'failed' | 'interrupted' } = {},
		): Promise<void> {
			await driver.startTurn(id, o.text);
			if (o.tool !== false) await driver.finishTool(id, await driver.startTool(id));
			if (o.outcome === 'failed') await driver.failReply(id);
			else await driver.reply(id);
			await driver.endTurn(id, o.outcome);
		},
		async setTitle(id: string, title: string): Promise<void> {
			await write(
				`UPDATE session_v2 SET title = ${quote(title)}, time_updated = ${now()} WHERE id = ${quote(id)};`,
			);
		},
		async setModel(id: string, model: OpenCodeModel): Promise<void> {
			get(id).model = model;
			await write(
				`UPDATE session_v2 SET model = ${quote(JSON.stringify(model))}, time_updated = ${now()} WHERE id = ${quote(id)};`,
			);
		},
		async archive(id: string): Promise<void> {
			await write(`UPDATE session_v2 SET time_archived = ${now()} WHERE id = ${quote(id)};`);
		},
		/** The id OpenCode writes into a terminal record for this session. */
		recordId: openCodeRecordId,
		/** The OSC 7501 payloads OpenCode writes for this session and its TUI. */
		payloads(id: string, o: { title?: string } = {}): OpenCodePayloads {
			const recordId = openCodeRecordId(id);
			const title = `:title=${b64(o.title ?? 'New session')}`;
			const idle = 'state=idle:app=opencode';
			const rootWorking = `state=working:app=opencode${title}`;
			const working = `state=working:id=${recordId}:app=opencode${title}`;
			const cleared = `state=clear:id=${recordId}`;
			return {
				idle,
				rootWorking,
				working,
				blocked: (kind = 'permission') =>
					`state=blocked:kind=${kind}:id=${recordId}:app=opencode${title}`,
				cleared,
				exit: 'state=clear',
				turn: [idle, rootWorking, working, cleared, idle],
			};
		},
	};
	return driver;
}

export type OpenCodeFixtureDriver = ReturnType<typeof createOpenCodeFixtureDriver>;
