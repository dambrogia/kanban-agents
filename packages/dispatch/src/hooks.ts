import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import type { Config } from '#src/config';
import { agentEnvironment, asAgent } from '#src/env';
import { ApiError } from '@kanban-agents/client';
import { KanbanError } from '#src/errors';
import { Kanban } from '#src/kanban';

export type Hook = keyof Config['hooks'];

/**
 * Runs a hook through the shell. Returns its exit code, 0 if the product has none.
 * - setup and after run in the worktree, on code the agent may have written: as the agent (runAs), with the agent's
 *   environment and token, and stopped after hookTimeoutMinutes.
 * - afterMerge runs in the main checkout, on the code just merged: as the agent too, with the agent's environment and
 *   no token, the run's being revoked. Nothing an agent wrote runs as the dispatcher's user.
 * - notify is the dispatcher's own, without its token, from the config's folder. It is only used when the server
 *   can't be reached.
 */
export function runHook(config: Config, hook: Hook, cwd: string, env: Record<string, string> = {}): number {
    const command = config.hooks[hook];

    if (command === undefined) {
        return 0;
    }

    if (hook !== 'notify') {
        const run = hook === 'afterMerge' ? { ...env, KANBAN_TOKEN: '' } : env;
        const [file, args, childEnv] = asAgent(config, '/bin/sh', ['-c', command], agentEnvironment(config, run));
        const limit = hook === 'afterMerge' ? {} : { timeout: config.hookTimeoutMinutes * 60_000, killSignal: 'SIGKILL' as const };
        const result = spawnSync(file, args, { cwd, stdio: 'inherit', env: childEnv, ...limit });

        return result.status ?? 1;
    }

    const result = spawnSync(command, { cwd, shell: true, stdio: 'inherit', env: withoutToken({ ...process.env, ...env }) });

    return result.status ?? 1;
}

/** action: a ticket waits on a person. The others are about the dispatcher itself. */
export type Level = 'info' | 'action' | 'warn' | 'error' | 'critical';

/**
 * Tells people, through the server's notification sinks. When the server can't be reached or won't take the
 * dispatcher's token, or for the outage itself (fallback), it goes to the notify hook instead, if there is one: nothing
 * else would carry it. Always logged.
 */
export async function notify(config: Config, level: Level, message: string, { ticket, fallback = false }: { ticket?: string; fallback?: boolean } = {}): Promise<void> {
    console.error(`${new Date().toISOString()} ${level}: ${message}`);

    if (! fallback) {
        try {
            await new Kanban(config).event({ level, message, ...(ticket === undefined ? {} : { ticket }) });
            return;
        } catch (error) {
            // the server can't be reached, or won't take this dispatcher's token, or there is no token at all: the
            // server can't carry this, so the hook does. Anything else, such as too many notifications, is only logged
            const unusable = (error instanceof KanbanError && (error.unreachable || error.code === 7))
                || (error instanceof ApiError && (error.code === 4 || error.code === 7));

            if (! unusable) {
                console.error(`${new Date().toISOString()} warn: could not send that notification: ${error instanceof Error ? error.message : error}`);
                return;
            }
        }
    }

    runHook(config, 'notify', dirname(config.file), { KANBAN_NOTIFY_LEVEL: level, KANBAN_NOTIFY_MESSAGE: message });
}

/** An empty KANBAN_TOKEN, so the kanban CLI doesn't fall back to the dispatcher's client.json either. */
function withoutToken(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return { ...env, KANBAN_TOKEN: '' };
}
