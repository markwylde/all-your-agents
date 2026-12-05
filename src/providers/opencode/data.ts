import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { Fs, Sqlite, SqliteRow, SqliteValue } from '../../helpers/types.ts';
import type { SessionEvent, SessionSnapshot, TurnFact } from '../../types.ts';

export const PROVIDER = 'opencode';
export const HARNESS = 'OpenCode';
/** Largest JSON `data` value read from one row. */
export const MAX_PAYLOAD = 4 * 1024 * 1024;
const PAGE = 256;

export type Reader = { fs: Fs; sqlite?: Sqlite };
export type Paths = { db: string; log: string };

/** `$OPENCODE_DB`, else `opencode.db` under `dataDir`, `$XDG_DATA_HOME/opencode` or `~/.local/share/opencode`. */
export function pathsOf(dataDir?: string): Paths {
	const xdg = process.env.XDG_DATA_HOME;
	const dir =
		dataDir ?? join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.local', 'share'), 'opencode');
	const env = process.env.OPENCODE_DB;
	const db = env ? (isAbsolute(env) ? env : join(dir, env)) : join(dir, 'opencode.db');
	return { db, log: join(dirname(db), 'log', 'opencode.log') };
}

/** OpenCode's own session ids. Any other id reaches the terminal hashed. */
const VALID_ID = /^[A-Za-z0-9_.+-]{1,32}$/;
const HASHED_ID = /^ses_[0-9a-f]{16}$/;

/** The id OpenCode writes into an OSC 7501 record for session `id`. */
export function recordIdOf(id: string): string {
	return VALID_ID.test(id)
		? id
		: `ses_${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
}

export type SessionRow = {
	id: string;
	cwd?: string;
	title?: string;
	model?: string;
	createdAt?: number;
	updatedAt?: number;
	busyAt?: number;
	idleAt?: number;
	outcome?: 'completed' | 'failed' | 'interrupted';
	archived: boolean;
};

const SESSION_COLUMNS =
	'id, directory, title, parent_id, model, time_created, time_updated, time_busy, time_idle, idle_outcome, time_archived';

export const num = (value: SqliteValue | unknown): number | undefined => {
	const n = typeof value === 'bigint' ? Number(value) : value;
	return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
};

const text = (value: unknown, max = 65536): string | undefined =>
	typeof value === 'string' && value.length <= max && value.trim() ? value : undefined;

const json = (value: unknown): Record<string, unknown> | undefined => {
	if (typeof value !== 'string' || value.length > MAX_PAYLOAD) return undefined;
	try {
		const parsed: unknown = JSON.parse(value);
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
};

/** `{ id, providerID }` as OpenCode names it on the command line: `provider/model`. */
export function modelOf(value: unknown): string | undefined {
	const model =
		typeof value === 'string' ? json(value) : (value as Record<string, unknown> | undefined);
	if (!model || typeof model !== 'object') return undefined;
	const id = text(model.id, 512);
	if (!id) return undefined;
	const provider = text(model.providerID, 512);
	return provider ? `${provider}/${id}` : id;
}

export function outcomeOf(value: unknown): SessionRow['outcome'] {
	if (value === 'succeeded') return 'completed';
	if (value === 'failed') return 'failed';
	if (value === 'interrupted') return 'interrupted';
	return undefined;
}

/** One `session_v2` row, or nothing when it is not a usable root session. */
export function parseSession(row: SqliteRow): SessionRow | undefined {
	if (typeof row.id !== 'string' || !row.id || row.id.length > 512) return undefined;
	if (row.parent_id != null && row.parent_id !== '') return undefined;
	const session: SessionRow = { id: row.id, archived: row.time_archived != null };
	const cwd = text(row.directory, 4096);
	if (cwd) session.cwd = cwd;
	const title = text(row.title);
	if (title) session.title = title;
	const model = modelOf(row.model);
	if (model) session.model = model;
	const fields = [
		['createdAt', row.time_created],
		['updatedAt', row.time_updated],
		['busyAt', row.time_busy],
		['idleAt', row.time_idle],
	] as const;
	for (const [key, value] of fields) {
		const at = num(value);
		if (at != null) session[key] = at;
	}
	const outcome = outcomeOf(row.idle_outcome);
	if (outcome) session.outcome = outcome;
	return session;
}

export function snapshotOf(session: SessionRow): SessionSnapshot {
	const snapshot: SessionSnapshot = { id: session.id, harness: HARNESS, provider: PROVIDER };
	if (session.cwd) snapshot.cwd = session.cwd;
	if (session.title) snapshot.title = session.title;
	if (session.createdAt != null) snapshot.startedAt = session.createdAt;
	if (session.updatedAt != null) snapshot.updatedAt = session.updatedAt;
	if (session.model) snapshot.model = session.model;
	return snapshot;
}

async function exists(ctx: Reader, db: string): Promise<boolean> {
	return !!ctx.sqlite && !!(await ctx.fs.stat(db).catch(() => null))?.isFile;
}

/** Root sessions that are not archived, oldest first. */
export async function sessions(ctx: Reader, db: string, id?: string): Promise<SessionRow[]> {
	if (!(await exists(ctx, db)) || !ctx.sqlite) return [];
	const rows = await ctx.sqlite.query(
		db,
		`SELECT ${SESSION_COLUMNS} FROM session_v2 WHERE parent_id IS NULL AND time_archived IS NULL${id != null ? ' AND id = ?' : ''} ORDER BY time_created, id`,
		id != null ? [id] : [],
	);
	const result: SessionRow[] = [];
	for (const row of rows) {
		const session = parseSession(row);
		if (session) result.push(session);
	}
	return result;
}

/** One root session, archived or not. */
export async function sessionRow(
	ctx: Reader,
	db: string,
	id: string,
): Promise<SessionRow | undefined> {
	if (!(await exists(ctx, db)) || !ctx.sqlite) return undefined;
	const rows = await ctx.sqlite.query(
		db,
		`SELECT ${SESSION_COLUMNS} FROM session_v2 WHERE id = ? LIMIT 1`,
		[id],
	);
	return rows[0] ? parseSession(rows[0]) : undefined;
}

/**
 * The session a terminal record names: by id, or, for OpenCode's hashed form of an id that
 * is not valid, by hashing the ids of the open root sessions that are not valid.
 */
export async function resolveRecordId(
	ctx: Reader,
	db: string,
	recordId: string,
): Promise<SessionRow | undefined> {
	if (recordId.length > 512) return undefined;
	const direct = await sessionRow(ctx, db, recordId);
	if (direct) return direct;
	if (!HASHED_ID.test(recordId) || !ctx.sqlite || !(await exists(ctx, db))) return undefined;
	const rows = await ctx.sqlite.query(
		db,
		'SELECT id FROM session_v2 WHERE parent_id IS NULL AND time_archived IS NULL',
	);
	for (const row of rows) {
		if (typeof row.id !== 'string' || VALID_ID.test(row.id)) continue;
		if (recordIdOf(row.id) === recordId) return sessionRow(ctx, db, row.id);
	}
	return undefined;
}

export type Part = { ordinal: number; type?: string; data: Record<string, unknown> };
export type Message = {
	id: string;
	type: string;
	seq: number;
	at?: number;
	data: Record<string, unknown>;
	parts: Part[];
};

/** A session's messages after `seq`, in order, each with its parts. */
export async function* messages(
	ctx: Reader,
	db: string,
	sessionId: string,
	after = -1,
): AsyncGenerator<Message> {
	if (!(await exists(ctx, db)) || !ctx.sqlite) return;
	const sqlite = ctx.sqlite;
	for (;;) {
		const rows = await sqlite.query(
			db,
			`SELECT id, type, seq, time_created, CASE WHEN length(data) <= ${MAX_PAYLOAD} THEN data ELSE NULL END AS data FROM session_message WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ${PAGE}`,
			[sessionId, after],
		);
		if (!rows.length) return;
		const page: Message[] = [];
		for (const row of rows) {
			const seq = num(row.seq);
			if (seq == null || seq <= after) return;
			after = seq;
			if (typeof row.id !== 'string' || typeof row.type !== 'string') continue;
			const message: Message = {
				id: row.id,
				type: row.type,
				seq,
				data: json(row.data) ?? {},
				parts: [],
			};
			const at = num(row.time_created);
			if (at != null) message.at = at;
			page.push(message);
		}
		const assistants = page.filter((m) => m.type === 'assistant');
		if (assistants.length) {
			const byId = new Map(assistants.map((m) => [m.id, m]));
			const parts = await sqlite.query(
				db,
				`SELECT message_id, ordinal, type, CASE WHEN length(data) <= ${MAX_PAYLOAD} THEN data ELSE NULL END AS data FROM session_part WHERE session_id = ? AND message_id IN (${assistants.map(() => '?').join(', ')}) ORDER BY message_id, ordinal`,
				[sessionId, ...assistants.map((m) => m.id)],
			);
			for (const row of parts) {
				const message = typeof row.message_id === 'string' ? byId.get(row.message_id) : undefined;
				const ordinal = num(row.ordinal);
				const data = json(row.data);
				if (!message || ordinal == null || !data) continue;
				message.parts.push({
					ordinal,
					type: typeof row.type === 'string' ? row.type : undefined,
					data,
				});
			}
			// Messages written before OpenCode split parts out keep them inline.
			for (const message of assistants) {
				if (message.parts.length || !Array.isArray(message.data.content)) continue;
				message.data.content.forEach((part: unknown, ordinal) => {
					if (part && typeof part === 'object' && !Array.isArray(part))
						message.parts.push({ ordinal, data: part as Record<string, unknown> });
				});
			}
		}
		yield* page;
		if (rows.length < PAGE) return;
	}
}

const timeOf = (data: Record<string, unknown>, key: string): number | undefined => {
	const time = data.time;
	return time && typeof time === 'object' ? num((time as Record<string, unknown>)[key]) : undefined;
};

/** An assistant message is final once completed; any other message is final when written. */
export const finalMessage = (message: Message): boolean =>
	message.type !== 'assistant' ||
	timeOf(message.data, 'completed') != null ||
	message.data.finish != null ||
	message.data.error != null;

/** A tool part that has not finished yet: its message may still change. */
const pendingTool = (message: Message): boolean =>
	message.parts.some((part) => {
		if ((part.type ?? part.data.type) !== 'tool') return false;
		const state = part.data.state as Record<string, unknown> | undefined;
		const status = state && typeof state === 'object' ? state.status : undefined;
		return status !== 'completed' && status !== 'error';
	});

export type Keyed = { key: string; event: SessionEvent };

/**
 * The transcript events of one message, each with a key that names it, so a message read
 * again as it grows yields only what is new. Text is yielded once its message is final.
 */
export function eventsOf(message: Message, final: boolean): Keyed[] {
	const out: Keyed[] = [];
	const { data } = message;
	if (message.type === 'user') {
		const body = typeof data.text === 'string' ? data.text : undefined;
		if (body != null)
			out.push({
				key: message.id,
				event: { kind: 'user', text: body, raw: data, ...at(message.at) },
			});
		return out;
	}
	if (message.type === 'idle') {
		const outcome = outcomeOf(data.outcome);
		const event: SessionEvent = { kind: 'turn-end', raw: data, ...at(message.at) };
		if (outcome) event.outcome = outcome;
		out.push({ key: message.id, event });
		return out;
	}
	if (message.type !== 'assistant') return out;
	const model = modelOf(data.model);
	for (const part of [...message.parts].sort((a, b) => a.ordinal - b.ordinal)) {
		const type = part.type ?? part.data.type;
		if (type === 'text' && final) {
			const body = typeof part.data.text === 'string' ? part.data.text : undefined;
			if (body == null) continue;
			const event: SessionEvent = {
				kind: 'assistant',
				text: body,
				raw: part.data,
				...at(timeOf(data, 'completed') ?? message.at),
			};
			if (model) event.model = model;
			out.push({ key: `${message.id}:${part.ordinal}:text`, event });
		} else if (type === 'tool') {
			const id = text(part.data.id, 512) ?? `${message.id}:${part.ordinal}`;
			const name = text(part.data.name, 512) ?? 'tool';
			out.push({
				key: `${message.id}:${id}:tool`,
				event: {
					kind: 'tool',
					id,
					name,
					raw: part.data,
					...at(timeOf(part.data, 'created') ?? message.at),
				},
			});
			const state = part.data.state as Record<string, unknown> | undefined;
			const status = state && typeof state === 'object' ? state.status : undefined;
			if (status === 'completed' || status === 'error')
				out.push({
					key: `${message.id}:${id}:result`,
					event: {
						kind: 'tool-result',
						id,
						isError: status === 'error',
						raw: part.data,
						...at(timeOf(part.data, 'completed')),
					},
				});
		}
	}
	const error = data.error as Record<string, unknown> | undefined;
	if (final && error && typeof error === 'object') {
		out.push({
			key: `${message.id}:error`,
			event: {
				kind: 'error',
				message: text(error.message) ?? text(error.type, 512) ?? 'error',
				raw: error,
				...at(timeOf(data, 'completed') ?? message.at),
			},
		});
	}
	return out;
}

function at(value: number | undefined): { at?: number } {
	return value != null ? { at: value } : {};
}

/** Reads a session's transcript as it grows, yielding each event once. */
export type Cursor = {
	/** Every message up to this seq is final and fully yielded. */
	settled: number;
	/** Keys already yielded for messages after `settled`. */
	seen: Map<string, Set<string>>;
	/** The last failed reply's message, for the turn end it belongs to. */
	error?: string;
};

export const cursor = (): Cursor => ({ settled: -1, seen: new Map() });

export async function readNew(
	ctx: Reader,
	db: string,
	sessionId: string,
	state: Cursor,
): Promise<SessionEvent[]> {
	const read: Message[] = [];
	for await (const message of messages(ctx, db, sessionId, state.settled)) read.push(message);
	const out: SessionEvent[] = [];
	let settling = true;
	read.forEach((message, index) => {
		// A later message means its text is complete, but a tool still running may yet finish.
		const final = finalMessage(message) || index < read.length - 1;
		const settles = final && !pendingTool(message);
		const seen = state.seen.get(message.id) ?? new Set<string>();
		for (const { key, event } of eventsOf(message, final)) {
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(event);
		}
		if (settling && settles) {
			state.settled = message.seq;
			state.seen.delete(message.id);
		} else {
			settling = false;
			state.seen.set(message.id, seen);
		}
	});
	return out;
}

/** Turn facts for the core, from transcript events. */
export function factsOf(events: SessionEvent[], state: { error?: string }): TurnFact[] {
	const facts: TurnFact[] = [];
	for (const event of events) {
		if (event.kind === 'user') {
			state.error = undefined;
			facts.push({ type: 'turn-started', ...(event.at != null ? { at: event.at } : {}) });
		} else if (event.kind === 'tool') {
			const fact: TurnFact = { type: 'tool-started', id: event.id, name: event.name };
			if (event.at != null) fact.startedAt = event.at;
			facts.push(fact);
		} else if (event.kind === 'tool-result') {
			facts.push({
				type: 'tool-finished',
				id: event.id,
				...(event.at != null ? { at: event.at } : {}),
			});
		} else if (event.kind === 'error') {
			state.error = event.message;
		} else if (event.kind === 'turn-end') {
			const fact: TurnFact = { type: 'turn-ended', outcome: event.outcome ?? 'completed' };
			if (event.at != null) fact.endedAt = event.at;
			if (fact.outcome === 'failed' && state.error) fact.error = state.error;
			facts.push(fact);
			state.error = undefined;
		}
	}
	return facts;
}
