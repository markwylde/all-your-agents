/**
 * Terminal hints: OSC payloads a host that owns a PTY has already split from the terminal
 * stream, handed to the core so providers can bind sessions to terminals. The core decodes
 * the program-status records of OSC 7501 and keeps a small replay state per terminal. It
 * never reads `app`: which harness a record belongs to is each provider's business.
 */

export const STATUS_OSC = 7501;

/** Payloads longer than this, in UTF-8 bytes, are ignored. */
export const MAX_PAYLOAD_BYTES = 4096;

/** Child ids kept per terminal; the least recently updated is dropped beyond it. */
export const MAX_CHILDREN = 64;

export type TerminalRecordState = 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear';

/** One decoded OSC 7501 record. A record without `id` is the root record of its terminal. */
export type TerminalRecord = {
	state: TerminalRecordState;
	id?: string;
	app?: string;
	kind?: string;
	progress?: number;
	title?: string;
	msg?: string;
};

/** A decoded record, with the terminal it came from. */
export type TerminalHint = TerminalRecord & { terminalId: string; pid?: number };

/** The terminal's handle closed, was replaced by a new attach, or the host closed it. */
export type TerminalClosed = { terminalId: string; pid?: number; closed: true };

export type TerminalEvent = TerminalHint | TerminalClosed;

export type TerminalListener = (event: TerminalEvent) => void;

export type TerminalAttachOptions = {
	/** The host's id for the terminal. Non-empty. */
	id: string;
	/** The terminal's shell process, when the host knows it. */
	pid?: number;
};

export type TerminalHandle = {
	/**
	 * One OSC sequence the host parsed from this terminal's output: its code and the payload
	 * after `<code>;`. Codes other than 7501, and malformed payloads, are ignored.
	 */
	osc(code: number | string, payload: string): void;
	/** The terminal is gone. Later calls on this handle do nothing. */
	close(): void;
};

export type Terminals = {
	attach(opts: TerminalAttachOptions): TerminalHandle;
};

const STATES = new Set<string>(['idle', 'working', 'done', 'blocked', 'error', 'clear']);
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const encoder = new TextEncoder();

function fromBase64(value: string): string | undefined {
	if (!BASE64.test(value)) return undefined;
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(value, 'base64'));
	} catch {
		return undefined;
	}
}

/**
 * Decodes an OSC 7501 payload (`state=…[:kind=…][:progress=N][:id=…]:app=…[:title=<b64>][:msg=<b64>]`).
 * Returns nothing for a capability query or reply (`?…`), an oversized payload, a payload
 * without a known `state`, or one with an empty `id`.
 */
export function decodeStatusRecord(payload: string): TerminalRecord | undefined {
	if (typeof payload !== 'string' || payload.startsWith('?')) return undefined;
	if (payload.length > MAX_PAYLOAD_BYTES || encoder.encode(payload).length > MAX_PAYLOAD_BYTES)
		return undefined;
	const fields = new Map<string, string>();
	for (const pair of payload.split(':')) {
		const at = pair.indexOf('=');
		if (at <= 0) continue;
		fields.set(pair.slice(0, at), pair.slice(at + 1));
	}
	const state = fields.get('state');
	if (!state || !STATES.has(state)) return undefined;
	const record: TerminalRecord = { state: state as TerminalRecordState };
	const id = fields.get('id');
	if (id != null) {
		if (!id) return undefined;
		record.id = id;
	}
	const app = fields.get('app');
	if (app != null) record.app = app;
	const kind = fields.get('kind');
	if (kind != null) record.kind = kind;
	const progress = fields.get('progress');
	if (progress != null && /^\d{1,3}$/.test(progress) && Number(progress) <= 100)
		record.progress = Number(progress);
	for (const key of ['title', 'msg'] as const) {
		const raw = fields.get(key);
		if (raw == null) continue;
		const text = fromBase64(raw);
		if (text != null) record[key] = text;
	}
	return record;
}

type TerminalState = {
	id: string;
	pid?: number;
	root?: TerminalRecord;
	/** Insertion order is update order: the first entry is the least recently updated. */
	children: Map<string, TerminalRecord>;
};

type Subscription = {
	listener: TerminalListener;
	owner: unknown;
	/** Live events held back while this subscription's replay is still being delivered. */
	pending?: TerminalEvent[];
};

/**
 * The core's side of terminal hints: the attached terminals, their replay state, and the
 * listeners providers registered through their watch context.
 */
export function createTerminalHub(onListenerError: (owner: unknown, error: unknown) => void) {
	const terminals = new Map<string, TerminalState>();
	const subscriptions = new Set<Subscription>();

	const deliver = (sub: Subscription, event: TerminalEvent): void => {
		try {
			sub.listener(event);
		} catch (error) {
			onListenerError(sub.owner, error);
		}
	};

	const broadcast = (event: TerminalEvent): void => {
		for (const sub of [...subscriptions]) {
			if (!subscriptions.has(sub)) continue;
			if (sub.pending) sub.pending.push(event);
			else deliver(sub, event);
		}
	};

	const hint = (t: TerminalState, record: TerminalRecord): TerminalHint => {
		const event: TerminalHint = { terminalId: t.id, ...record };
		if (t.pid != null) event.pid = t.pid;
		return event;
	};

	const closed = (t: TerminalState): TerminalClosed => {
		const event: TerminalClosed = { terminalId: t.id, closed: true };
		if (t.pid != null) event.pid = t.pid;
		return event;
	};

	const remember = (t: TerminalState, record: TerminalRecord): void => {
		if (record.id == null) {
			t.root = record;
			if (record.state === 'clear') t.children.clear();
			return;
		}
		t.children.delete(record.id);
		t.children.set(record.id, record);
		for (const oldest of t.children.keys()) {
			if (t.children.size <= MAX_CHILDREN) break;
			t.children.delete(oldest);
		}
	};

	const detach = (t: TerminalState): void => {
		if (terminals.get(t.id) !== t) return;
		terminals.delete(t.id);
		broadcast(closed(t));
	};

	const terminalsApi: Terminals = {
		attach(opts) {
			const id = opts?.id;
			if (typeof id !== 'string' || !id)
				throw new TypeError('terminals.attach needs a non-empty id');
			const previous = terminals.get(id);
			if (previous) detach(previous);
			const state: TerminalState = { id, children: new Map() };
			const pid = opts.pid;
			if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) state.pid = pid;
			terminals.set(id, state);
			const current = (): boolean => terminals.get(id) === state;
			return {
				osc(code, payload) {
					if (!current() || Number(code) !== STATUS_OSC) return;
					const record = decodeStatusRecord(payload);
					if (!record) return;
					remember(state, record);
					broadcast(hint(state, record));
				},
				close() {
					detach(state);
				},
			};
		},
	};

	return {
		terminals: terminalsApi,
		/**
		 * Replay every attached terminal's state to `listener`, then deliver live events. The
		 * replay is a snapshot taken now; a record or close the listener causes meanwhile is
		 * held back and delivered, in order, once the replay is done. A terminal that closes
		 * during the replay gets no more replayed records, only its close notice.
		 */
		subscribe(listener: TerminalListener, owner: unknown): () => void {
			const sub: Subscription = { listener, owner, pending: [] };
			subscriptions.add(sub);
			const snapshot = [...terminals.values()].map((t) => ({
				t,
				records: [...(t.root ? [t.root] : []), ...t.children.values()],
			}));
			for (const { t, records } of snapshot) {
				for (const record of records) {
					if (!subscriptions.has(sub) || terminals.get(t.id) !== t) break;
					deliver(sub, hint(t, record));
				}
			}
			const pending = sub.pending ?? [];
			while (pending.length && subscriptions.has(sub))
				deliver(sub, pending.shift() as TerminalEvent);
			delete sub.pending;
			return () => {
				subscriptions.delete(sub);
			};
		},
		/** Forget every terminal; their handles do nothing from now on. */
		reset(): void {
			terminals.clear();
			subscriptions.clear();
		},
	};
}
