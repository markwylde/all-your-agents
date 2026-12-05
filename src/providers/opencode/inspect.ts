import { watchFile } from '../../helpers/watch-file.ts';
import type { InspectContext } from '../../provider.ts';
import type { SessionEvent } from '../../types.ts';
import { cursor, readNew, sessionRow } from './data.ts';

export async function* inspect(
	ctx: InspectContext,
	db: string,
	id: string,
): AsyncGenerator<SessionEvent> {
	// OpenCode child sessions are not reported as subagents.
	if (ctx.subagentId || !ctx.sqlite || ctx.signal?.aborted) return;
	if (!(await sessionRow(ctx, db, id))) return;
	let dirty = true,
		wake: (() => void) | undefined;
	const notify = (): void => {
		dirty = true;
		wake?.();
		wake = undefined;
	};
	const handles = ctx.follow
		? [db, `${db}-wal`].map((p) => watchFile(ctx.fs, p, notify, { heldOpen: true }))
		: [];
	ctx.signal?.addEventListener('abort', notify, { once: true });
	const state = cursor();
	try {
		do {
			if (ctx.signal?.aborted) return;
			dirty = false;
			const events = await readNew(ctx, db, id, state);
			if (ctx.signal?.aborted) return;
			yield* events;
			if (!ctx.follow) return;
			if (!dirty && !ctx.signal?.aborted)
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
		} while (!ctx.signal?.aborted);
	} finally {
		for (const handle of handles) handle.close();
		ctx.signal?.removeEventListener('abort', notify);
	}
}
