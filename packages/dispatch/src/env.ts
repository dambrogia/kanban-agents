import type { Config } from '#src/config';

/** What every process needs, from the dispatcher's environment. */
const BASICS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_*', 'TERM', 'TMPDIR', 'TZ'];
/**
 * sudo sets these itself: -H the other user's HOME, USER, LOGNAME and SHELL, and PATH from secure_path, or the
 * caller's when there is none. Most sudoers set secure_path, and then refuse PATH in --preserve-env.
 */
const SET_BY_SUDO = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH'];

/**
 * The environment for code the agent runs or wrote: the agent itself, and the setup and after hooks. Only the
 * basics, the variables named in passEnv, and the run's own, never the rest of the dispatcher's environment.
 * The run's variables include the agent's token, which replaces any KANBAN_TOKEN of the dispatcher's.
 */
export function agentEnvironment(config: Config, run: Record<string, string>): Record<string, string> {
    const patterns = [...BASICS, ...config.passEnv].filter((pattern) => pattern !== 'KANBAN_TOKEN');
    const passed = Object.entries(process.env).filter((entry): entry is [string, string] =>
        entry[1] !== undefined && ! entry[0].startsWith('KANBAN_') && patterns.some((pattern) => matches(entry[0], pattern)));

    return { ...Object.fromEntries(passed), ...run };
}

/**
 * The command, arguments and environment to run something as the agent's user. With runAs, through
 * sudo -n -H -u <user>: the variables go through the environment with --preserve-env, never the command line, where
 * other users could read the token, and sudo drops everything else.
 */
export function asAgent(config: Config, command: string, args: string[], env: Record<string, string>): [string, string[], Record<string, string>] {
    if (config.runAs === undefined) {
        return [command, args, env];
    }

    const preserved = Object.keys(env).filter((name) => ! SET_BY_SUDO.includes(name));

    return ['sudo', ['-n', '-H', '-u', config.runAs, `--preserve-env=${preserved.join(',')}`, '--', command, ...args], env];
}

function matches(name: string, pattern: string): boolean {
    return pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
}
