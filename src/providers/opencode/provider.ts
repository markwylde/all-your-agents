import type { ProcessInfo, ProcessWatchResult } from '../../helpers/types.ts';
import type { Provider, WatchContext } from '../../provider.ts';
import type { SessionStatus } from '../../types.ts';
import {
	type Cursor,
	cursor,
	factsOf,
	HARNESS,
	PROVIDER,
	pathsOf,
	readNew,
	resolveRecordId,
	type SessionRow,
	sessionRow,
	sessions,
	snapshotOf,
} from './data.ts';
import { inspect } from './inspect.ts';

/** The most child ids kept per terminal, as the core keeps. */
const MAX_CHILDREN = 64;
const APP = 'opencode';
const WAIT_KINDS = new Set(['permission', 'question', 'auth']);

type ChildRecord = { state: string; kind?: string };
type Child = {
	record: ChildRecord;
	/** The last `app` a record for this id named. Without one, the root's app applies. */
	app?: string;
	/** A binding was made from it. Only a new record for the id binds it again. */
	consumed: boolean;
};
type Terminal = {
	id: string;
	pid?: number;
	rootApp?: string;
	children: Map<string, Child>;
};
type Binding = {
	id: string;
	recordId: string;
	terminal: Terminal;
	pid?: number;
	startTime?: number;
	process?: ProcessWatchResult;
	cursor: Cursor;
	row: SessionRow;
	active: boolean;
};

const isPid = (pid: unknown): pid is number =>
	typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0;

/**
 * OpenCode 2: one daemon owns `opencode.db`; TUIs are its clients and never open it. A
 * session is live only once an attached terminal's OSC 7501 child record names it.
 */
export function opencode(options: { dataDir?: string } = {}): Provider {
	// Each watch context owns its own state, even when a provider is reused by two instances.
	const reconcilers = new WeakMap<WatchContext['emit'], (pid?: number) => Promise<void>>();
	return {
		id: PROVIDER,
		harness: HARNESS,
		async *list(ctx) {
			for (const session of await sessions(ctx, pathsOf(options.dataDir).db, ctx.id)) {
				const at = session.updatedAt ?? session.createdAt;
				if (ctx.since != null && (at == null || at < ctx.since)) continue;
				yield snapshotOf(session);
			}
		},
		inspect: (ctx, id) => inspect(ctx, pathsOf(options.dataDir).db, id),
		revalidate: (ctx, pid) => reconcilers.get(ctx.emit)?.(pid),
		async watch(ctx) {
			if (!ctx.sqlite) return () => {};
			const { db, log } = pathsOf(options.dataDir);
			let stopped = false;
			const terminals = new Map<string, Terminal>();
			const bindings = new Map<string, Binding>();
			/** Sessions bound before in this watch: binding one again opens it. */
			const bound = new Set<string>();
			let queue: Promise<void> = Promise.resolve();
			const enqueue = (fn: () => Promise<void>): Promise<void> => {
				queue = queue
					.then(async () => {
						if (!stopped) await fn();
					})
					.catch((error) => {
						if (!stopped) ctx.reportError(error);
					});
				return queue;
			};
			const drain = async (): Promise<void> => {
				let last: Promise<void>;
				do {
					last = queue;
					await last;
				} while (last !== queue);
			};

			const close = (b: Binding): void => {
				if (!b.active) return;
				b.active = false;
				if (bindings.get(b.id) === b) bindings.delete(b.id);
				if (b.process && b.process !== 'unsupported') b.process.stop();
				if (!stopped) ctx.emit('session:close', { id: b.id });
			};
			/** Its process exited: close it, and let another terminal naming it bind it. */
			const closeExited = (b: Binding): void => {
				if (!b.active) return;
				close(b);
				void enqueue(tryBindAll);
			};
			/** Closes the terminal's sessions; another terminal naming one may now bind it. */
			const closeTerminal = async (terminal: Terminal): Promise<void> => {
				let closed = false;
				for (const b of [...bindings.values()])
					if (b.terminal === terminal) {
						close(b);
						closed = true;
					}
				if (closed) await tryBindAll();
			};

			const statusOf = (b: Binding): { status: SessionStatus; waitingFor?: string } => {
				const child = b.terminal.children.get(b.recordId)?.record;
				if (child?.state === 'blocked')
					return {
						status: 'waiting',
						waitingFor: child.kind && WAIT_KINDS.has(child.kind) ? child.kind : 'input',
					};
				const { busyAt, idleAt } = b.row;
				if ((busyAt != null && (idleAt == null || busyAt > idleAt)) || child?.state === 'working')
					return { status: 'running' };
				return { status: 'idle' };
			};

			/** The one OpenCode process on the shell's terminal that holds the log open. */
			const probe = async (shellPid?: number): Promise<number | undefined> => {
				const { tty, holders } = ctx.processes;
				if (shellPid == null || !tty || !holders) return undefined;
				const terminal = await tty.call(ctx.processes, shellPid).catch(() => undefined);
				if (!terminal) return undefined;
				const pids = [
					...new Set(await holders.call(ctx.processes, log).catch(() => [] as number[])),
				].filter(isPid);
				const matches: number[] = [];
				for (const pid of pids)
					if ((await tty.call(ctx.processes, pid).catch(() => undefined)) === terminal)
						matches.push(pid);
				return matches.length === 1 ? matches[0] : undefined;
			};

			const refresh = async (b: Binding): Promise<void> => {
				const row = await sessionRow(ctx, db, b.id);
				if (!b.active || stopped) return;
				if (!row) {
					close(b);
					return;
				}
				const events = await readNew(ctx, db, b.id, b.cursor);
				if (!b.active || stopped) return;
				const previous = b.row;
				b.row = row;
				for (const fact of factsOf(events, b.cursor))
					ctx.emit('turn', { sessionId: b.id, ...fact });
				if (
					row.idleAt != null &&
					row.idleAt !== previous.idleAt &&
					(row.busyAt == null || row.idleAt >= row.busyAt)
				)
					ctx.emit('turn', {
						sessionId: b.id,
						type: 'turn-ended',
						outcome: row.outcome ?? 'completed',
						endedAt: row.idleAt,
						...(row.outcome === 'failed' && b.cursor.error ? { error: b.cursor.error } : {}),
					});
				if (row.title && row.title !== previous.title)
					ctx.emit('title', { id: b.id, title: row.title, source: 'harness' });
				ctx.emit('session:update', {
					id: b.id,
					...(row.cwd ? { cwd: row.cwd } : {}),
					...(row.model ? { model: row.model } : {}),
					...(row.updatedAt != null ? { updatedAt: row.updatedAt } : {}),
				});
				ctx.emit('session:status', { id: b.id, ...statusOf(b) });
			};

			const isOpenCode = (terminal: Terminal, child: Child): boolean =>
				child.app != null ? child.app === APP : terminal.rootApp === APP;

			/**
			 * Binds the session a child record names. Every await is followed by a check that the
			 * terminal and its record are still the ones that asked, so a close or a root clear
			 * meanwhile binds nothing. The record is consumed only once the binding is made: a
			 * failed read leaves it to the next database notification.
			 */
			const tryBind = async (terminal: Terminal, recordId: string): Promise<void> => {
				const child = terminal.children.get(recordId);
				if (!child) return;
				const current = (): boolean =>
					!stopped &&
					terminals.get(terminal.id) === terminal &&
					terminal.children.get(recordId) === child &&
					!child.consumed &&
					isOpenCode(terminal, child);
				if (!current()) return;
				const row = await resolveRecordId(ctx, db, recordId);
				// Not written yet: held, and matched again on the next database notification.
				if (!row || !current()) return;
				// Bound to another terminal already: the first binding wins.
				if (bindings.has(row.id)) return;
				let pid = await probe(terminal.pid);
				if (!current()) return;
				let startTime: number | undefined;
				if (pid != null) {
					const info = await ctx.processInfo(pid).catch(() => ({ alive: false }) as ProcessInfo);
					if (!current()) return;
					if (info.alive) startTime = info.startTime;
					else pid = undefined;
				}
				const state = cursor();
				const events = await readNew(ctx, db, row.id, state);
				if (!current() || bindings.has(row.id)) return;
				child.consumed = true;
				const b: Binding = { id: row.id, recordId, terminal, cursor: state, row, active: true };
				bindings.set(row.id, b);
				if (pid != null) {
					b.pid = pid;
					if (startTime != null) b.startTime = startTime;
					b.process = ctx.watchProcess(pid, () => closeExited(b));
				}
				const { status, waitingFor } = statusOf(b);
				ctx.emit(bound.has(b.id) ? 'session:open' : 'session:create', {
					...snapshotOf(row),
					terminalId: terminal.id,
					...(b.pid != null ? { pid: b.pid } : {}),
					status,
					...(waitingFor ? { waitingFor } : {}),
				});
				bound.add(b.id);
				if (row.title) ctx.emit('title', { id: b.id, title: row.title, source: 'harness' });
				ctx.emit('activity:replay', { id: b.id, facts: factsOf(events, b.cursor) });
			};

			const tryBindAll = async (): Promise<void> => {
				for (const terminal of [...terminals.values()])
					for (const [recordId, child] of [...terminal.children])
						if (!child.consumed) await tryBind(terminal, recordId);
			};

			const refreshAll = async (): Promise<void> => {
				for (const b of [...bindings.values()]) await refresh(b);
				await tryBindAll();
			};

			let replaying = false;
			const onTerminal: Parameters<WatchContext['terminals']['subscribe']>[0] = (event) => {
				if (stopped) return;
				if ('closed' in event) {
					const terminal = terminals.get(event.terminalId);
					if (!terminal) return;
					terminals.delete(event.terminalId);
					void enqueue(() => closeTerminal(terminal));
					return;
				}
				let terminal = terminals.get(event.terminalId);
				if (!terminal) {
					terminal = { id: event.terminalId, children: new Map() };
					if (isPid(event.pid)) terminal.pid = event.pid;
					terminals.set(terminal.id, terminal);
				}
				const t = terminal;
				if (event.id == null) {
					if (event.app != null) t.rootApp = event.app;
					if (event.state === 'clear') {
						// The program exited: its sessions close, its child records go.
						t.children.clear();
						t.rootApp = undefined;
						void enqueue(() => closeTerminal(t));
					} else if (t.rootApp === APP) {
						for (const recordId of t.children.keys()) void enqueue(() => tryBind(t, recordId));
					}
					return;
				}
				const recordId = event.id;
				const child: Child = t.children.get(recordId) ?? {
					record: { state: event.state },
					consumed: false,
				};
				child.record = { state: event.state, ...(event.kind ? { kind: event.kind } : {}) };
				if (event.app != null) child.app = event.app;
				if (!replaying && event.state !== 'clear') child.consumed = false;
				t.children.delete(recordId);
				t.children.set(recordId, child);
				for (const [oldest] of t.children) {
					if (t.children.size <= MAX_CHILDREN) break;
					t.children.delete(oldest);
				}
				const b = [...bindings.values()].find((x) => x.terminal === t && x.recordId === recordId);
				if (b) {
					// A fast overlay on the database: blocked is never written there.
					child.consumed = true;
					void enqueue(() => refresh(b));
				} else void enqueue(() => tryBind(t, recordId));
			};

			const handles = [db, `${db}-wal`].map((path) =>
				ctx.watchFile(
					path,
					() => {
						void enqueue(refreshAll);
					},
					{ heldOpen: true },
				),
			);
			replaying = true;
			let unsubscribe: () => void;
			try {
				unsubscribe = ctx.terminals.subscribe(onTerminal);
			} finally {
				replaying = false;
			}
			const stop = (): void => {
				stopped = true;
				reconcilers.delete(ctx.emit);
				unsubscribe();
				for (const b of [...bindings.values()]) close(b);
				for (const handle of handles) handle.close();
			};
			try {
				await drain();
			} catch (error) {
				stop();
				throw error;
			}
			reconcilers.set(ctx.emit, (pid) =>
				enqueue(async () => {
					let closed = false;
					for (const b of [...bindings.values()]) {
						if (b.pid == null || (pid != null && b.pid !== pid)) continue;
						const info = await ctx
							.processInfo(b.pid)
							.catch(() => ({ alive: false }) as ProcessInfo);
						if (
							!info.alive ||
							(b.startTime != null && info.startTime != null && info.startTime !== b.startTime)
						) {
							close(b);
							closed = true;
						}
					}
					if (pid == null) await refreshAll();
					else if (closed) await tryBindAll();
				}),
			);
			return stop;
		},
	};
}
