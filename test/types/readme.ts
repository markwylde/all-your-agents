import type { Session, SessionActivity, SessionEvent, Subagent, Turn } from '../../src/index.js';
import AllYourAgents, {
	antigravityCli,
	builtInProviders,
	claudeCode,
	codexCli,
	grokBuild,
	ohMyPi,
	opencode,
} from '../../src/index.js';
import {
	createAntigravityFixtureDriver,
	createCodexFixtureDriver,
	createGrokFixtureDriver,
	createMemoryHarness,
	createOmpFixtureDriver,
	defineConformanceTests,
} from '../../src/testing/index.js';

const aya = AllYourAgents({
	providers: [
		...builtInProviders,
		claudeCode({ home: '/tmp/claude' }),
		grokBuild({ home: '/tmp/grok' }),
		codexCli({ home: '/tmp/codex' }),
		ohMyPi({ home: '/tmp/omp' }),
		opencode({ dataDir: '/tmp/opencode' }),
	],
	debounce: { quietMs: 25, maxLatencyMs: 1000 },
});

aya.on('session:create', (session: Session) => {
	const activity: SessionActivity = session.activity;
	void activity;
	void session.transcript;
	void session.events;
	void session.subagents;
});

aya.on('session:activity', (session) => {
	void session.activity.lastTurn;
});

void aya.running();
void aya.sessions({ since: 0, kind: 'headless' });
void aya.get('id');
void aya.reconcile(1);

const mem = createMemoryHarness();
defineConformanceTests({ name: 'memory', provider: mem.provider, driver: mem.driver });
defineConformanceTests({
	name: 'grok-build',
	provider: grokBuild({ home: '/tmp/grok' }),
	driver: createGrokFixtureDriver('/tmp/grok'),
});
defineConformanceTests({
	name: 'codex-cli',
	provider: codexCli({ home: '/tmp/codex' }),
	driver: createCodexFixtureDriver('/tmp/codex'),
});
defineConformanceTests({
	name: 'oh-my-pi',
	provider: ohMyPi({ home: '/tmp/omp' }),
	driver: createOmpFixtureDriver('/tmp/omp'),
});
const agy = createAntigravityFixtureDriver('/tmp/agy', { settleMs: 80 });
defineConformanceTests({
	name: 'antigravity-cli',
	provider: antigravityCli({ home: '/tmp/agy' }),
	driver: agy,
	processes: agy.processes,
});
void (async () => {
	const holder = await agy.spawnHolder('id');
	await agy.createLiveSession({ id: 'id', pid: holder.pid, cwd: '/tmp/app', title: 't' });
	void (await agy.prepareLock('id'));
	await holder.stop();
	await agy.dispose();
});
void AllYourAgents({ providers: [claudeCode()] });

// Terminal hints, as in the README.
const terminal = aya.terminals.attach({ id: 'tab-1', pid: 4242 });
terminal.osc(7501, 'state=working:id=ses_1:app=opencode');
terminal.close();

type _Turn = Turn;
type _Event = SessionEvent;
type _Sub = Subagent;
void 0 as unknown as _Turn;
void 0 as unknown as _Event;
void 0 as unknown as _Sub;
