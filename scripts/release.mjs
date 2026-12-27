// Use core directly so the release tooling doesn't install a second, bundled npm.
import semanticRelease, { getLogger, resolveConfig, resolveEnvCi } from '@semantic-release/core';

const { env, stdout, stderr } = process;
const cwd = process.cwd();
const context = {
	cwd,
	env,
	stdout,
	stderr,
	envCi: resolveEnvCi({ cwd, env }),
	logger: getLogger({ stdout, stderr }),
};

const dryRun = env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REF !== 'refs/heads/main';
const { options, plugins } = await resolveConfig(context, { dryRun }, { buildPlugins: true });
await semanticRelease({ context: { ...context, options }, plugins });
