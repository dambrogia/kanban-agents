import { spawnSync } from 'node:child_process';
import type { Config } from '#src/config';
import { agentEnvironment, asAgent } from '#src/env';

export type Hook = keyof Config['hooks'];

/**
 * Runs a hook through the shell. Returns its exit code, 0 if the product has none.
 * - setup and after run in the worktree, on code the agent may have written: as the agent (runAs), with the agent's
 *   environment and token, and stopped after hookTimeoutMinutes.
 * - afterMerge runs in the main checkout, as the dispatcher, but with the agent's environment and no token.
 * - notify is the dispatcher's own, without its token.
 */
export function runHook(config: Config, hook: Hook, cwd: string, env: Record<string, string> = {}): number {
    const command = config.hooks[hook];

    if (command === undefined) {
        return 0;
    }

    if (hook === 'setup' || hook === 'after') {
        const [file, args, childEnv] = asAgent(config, '/bin/sh', ['-c', command], agentEnvironment(config, env));
        const result = spawnSync(file, args, { cwd, stdio: 'inherit', env: childEnv, timeout: config.hookTimeoutMinutes * 60_000, killSignal: 'SIGKILL' });

        return result.status ?? 1;
    }

    const childEnv = hook === 'afterMerge'
        ? agentEnvironment(config, { ...env, KANBAN_TOKEN: '' })
        : withoutToken({ ...process.env, ...env });
    const result = spawnSync(command, { cwd, shell: true, stdio: 'inherit', env: childEnv });

    return result.status ?? 1;
}

/** action: a ticket waits on a person. The others are about the dispatcher itself. */
export type Level = 'info' | 'action' | 'warn' | 'error' | 'critical';

export function notify(config: Config, level: Level, message: string): void {
    console.error(`${new Date().toISOString()} ${level}: ${message}`);
    runHook(config, 'notify', config.repo, { KANBAN_NOTIFY_LEVEL: level, KANBAN_NOTIFY_MESSAGE: message });
}

/** An empty KANBAN_TOKEN, so the kanban CLI doesn't fall back to the dispatcher's client.json either. */
function withoutToken(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return { ...env, KANBAN_TOKEN: '' };
}
