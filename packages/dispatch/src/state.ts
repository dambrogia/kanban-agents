import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config } from '#src/config';

/** What the dispatcher remembers about a ticket's runs, in <stateDir>/runs/<ticket>.json. */
export type RunRecord = {
    ticket: string;
    /** The run in progress, if any. */
    run?: {
        /** The first 8 characters of the run's UUID: what names its worktree, log, branch messages and hold. */
        id: string;
        /** The run's UUID, which the server records it under. Missing in records from before runs were recorded. */
        uuid?: string | undefined;
        pid: number;
        status: string;
        worktree: string;
        startedAt: string;
        /** The run stopped because the server couldn't be reached. Not a failed attempt. */
        unreachable?: boolean | undefined;
        /** False while the tick is still holding the ticket: pid is then the tick's own. */
        held?: boolean | undefined;
    } | undefined;
    /** Failed runs per status, reset once the ticket moves on. */
    attempts: Record<string, number>;
    /** Worktrees kept after a merge conflict, until the conflict ticket is finished. */
    conflicts: { ticket: string; worktree: string; branch: string }[];
};

export const paths = (config: Config) => ({
    record: (ticket: string) => join(config.stateDir, 'runs', `${ticket}.json`),
    records: () => join(config.stateDir, 'runs'),
    worktree: (ticket: string, run: string) => join(config.stateDir, 'worktrees', `${ticket}-${run}`),
    log: (ticket: string, run: string) => join(config.stateDir, 'logs', new Date().toISOString().slice(0, 10), `${ticket}-${run}.json`),
    supervisorLog: () => join(config.stateDir, 'logs', 'supervisor.log'),
    pause: () => join(config.stateDir, 'PAUSE'),
    backoff: () => join(config.stateDir, 'BACKOFF'),
    lock: (name: string) => join(config.stateDir, 'locks', `${name}.lock`),
});

export function readRecord(config: Config, ticket: string): RunRecord {
    const file = paths(config).record(ticket);

    return fs.existsSync(file)
        ? JSON.parse(fs.readFileSync(file, 'utf8'))
        : { ticket, attempts: {}, conflicts: [] };
}

export function writeRecord(config: Config, record: RunRecord): void {
    const file = paths(config).record(record.ticket);
    const temp = `${file}.${randomUUID()}.tmp`;

    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(record, null, 2) + '\n');
    fs.renameSync(temp, file);
}

export function allRecords(config: Config): RunRecord[] {
    const dir = paths(config).records();

    return fs.existsSync(dir)
        ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => readRecord(config, name.slice(0, -5)))
        : [];
}

export function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/** Until when the queue is paused after a usage limit or an expired login, if it is. */
export function backoffUntil(config: Config): number {
    const file = paths(config).backoff();
    return fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
}

export function backOff(config: Config): void {
    fs.mkdirSync(config.stateDir, { recursive: true });
    fs.writeFileSync(paths(config).backoff(), String(Date.now() + config.backoffMinutes * 60_000));
}

/** A lock held by a living process. One left by a dead process is taken over. */
export async function withLock<T>(file: string, fn: () => T | Promise<T>): Promise<T> {
    fs.mkdirSync(dirname(file), { recursive: true });

    for (;;) {
        try {
            fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
            break;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw error;
            }

            const pid = Number(fs.readFileSync(file, 'utf8'));

            if (! isAlive(pid)) {
                fs.rmSync(file, { force: true });
                continue;
            }

            await new Promise((done) => setTimeout(done, 200));
        }
    }

    try {
        return await fn();
    } finally {
        fs.rmSync(file, { force: true });
    }
}
