import { spawnSync } from 'node:child_process';
import type { Config } from '#src/config';

export type Hook = keyof Config['hooks'];

/** Runs a hook through the shell. Returns its exit code, 0 if the product has none. */
export function runHook(config: Config, hook: Hook, cwd: string, env: Record<string, string> = {}): number {
    const command = config.hooks[hook];

    if (command === undefined) {
        return 0;
    }

    const result = spawnSync(command, { cwd, shell: true, stdio: 'inherit', env: { ...process.env, ...env } });

    return result.status ?? 1;
}

/** action: a ticket waits on a person. The others are about the dispatcher itself. */
export type Level = 'info' | 'action' | 'warn' | 'error' | 'critical';

export function notify(config: Config, level: Level, message: string): void {
    console.error(`${new Date().toISOString()} ${level}: ${message}`);
    runHook(config, 'notify', config.repo, { KANBAN_NOTIFY_LEVEL: level, KANBAN_NOTIFY_MESSAGE: message });
}
