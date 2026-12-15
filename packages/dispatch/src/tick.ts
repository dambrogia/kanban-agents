import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '#src/config';
import { deleteBranch, pull, removeWorktree } from '#src/git';
import { notify } from '#src/hooks';
import { KanbanError } from '#src/errors';
import { holder, Kanban } from '#src/kanban';
import { allRecords, backOff, backoffUntil, isAlive, paths, readRecord, withLock, writeRecord } from '#src/state';

export type TickResult = { started: string[]; recovered: string[]; skipped?: 'paused' | 'backoff' | 'unreachable' };

// from the package root, so it is the same whether this runs from dist or, in tests, from src
const bin = fileURLToPath(new URL('../dist/bin/kanban-dispatch.js', import.meta.url));

/**
 * One pass, meant for cron every minute: update the main checkout from the remote, recover crashed runs, clean up after resolved conflicts, then
 * pop until every group is at its limit and start a supervisor per ticket. With wait, it waits for them.
 */
export async function tick(config: Config, { wait = false } = {}): Promise<TickResult> {
    const children: ChildProcess[] = [];

    // so prompts, configs and hooks that others pushed are used from now on
    if (config.remote !== undefined && ! fs.existsSync(paths(config).pause())) {
        const failed = await withLock(paths(config).lock('merge'), () => pull(config.repo, config.remote!, config.baseBranch));

        if (failed !== undefined) {
            notify(config, 'warn', `Could not update ${config.baseBranch} from ${config.remote}, so runs use what is checked out: ${failed}`);
        }
    }

    const result = await withLock(paths(config).lock('tick'), async (): Promise<TickResult> => {
        if (fs.existsSync(paths(config).pause())) {
            return { started: [], recovered: [], skipped: 'paused' };
        }

        if (backoffUntil(config) > Date.now()) {
            return { started: [], recovered: [], skipped: 'backoff' };
        }

        const kanban = new Kanban(config);
        const started: string[] = [];
        let recovered: string[] = [];

        try {
            const name = await kanban.whoami();
            recovered = await recover(config, kanban, name);
            await cleanUpConflicts(config, kanban);

            for (const group of config.groups) {
                for (let ticket = await kanban.pop(group.boards, group.maxTaken); ticket !== null; ticket = await kanban.pop(group.boards, group.maxTaken)) {
                    const record = readRecord(config, ticket.id);
                    const runId = randomUUID().slice(0, 8);

                    // until the run commits or aborts, the agent's moves are only recorded
                    await kanban.hold(ticket.id, holder(name, runId));
                    const child = start(config, ticket.id, runId);
                    writeRecord(config, {
                        ...record,
                        run: { id: runId, pid: child.pid!, status: ticket.status, worktree: paths(config).worktree(ticket.id, runId), startedAt: new Date().toISOString() },
                    });
                    children.push(child);
                    started.push(ticket.id);
                }
            }
        } catch (error) {
            // like a usage limit: wait, and try again later. A ticket popped but not held is found by board stale
            if (! (error instanceof KanbanError && error.unreachable)) {
                throw error;
            }

            backOff(config);
            notify(config, 'critical', `The kanban server can't be reached: ${error.message}. Paused for ${config.backoffMinutes} min`);
            return { started, recovered, skipped: 'unreachable' };
        }

        return { started, recovered };
    });

    if (wait) {
        await Promise.all(children.map((child) => new Promise((done) => child.exitCode !== null ? done(null) : child.on('exit', done))));
    }

    return result;
}

function start(config: Config, ticket: string, runId: string): ChildProcess {
    const log = paths(config).supervisorLog();
    fs.mkdirSync(dirname(log), { recursive: true });
    const out = fs.openSync(log, 'a');

    const child = spawn(process.execPath, [bin, '--config', config.file, 'supervise', ticket, '--run', runId], {
        detached: true,
        stdio: ['ignore', out, out],
    });

    fs.closeSync(out);
    child.unref();
    return child;
}

/**
 * Runs whose supervisor died: abort the hold, count it as a failed attempt, and remove the worktree. A run that
 * stopped because the server couldn't be reached isn't the ticket's fault, so it doesn't count.
 */
async function recover(config: Config, kanban: Kanban, name: string): Promise<string[]> {
    const recovered: string[] = [];

    for (const record of allRecords(config)) {
        const run = record.run;

        if (run === undefined || isAlive(run.pid)) {
            continue;
        }

        const ticket = await kanban.view(record.ticket);
        const reason = run.unreachable
            ? `The run ${run.id} stopped because the kanban server couldn't be reached`
            : `The run ${run.id} stopped without finishing`;

        if (ticket.hold?.by === holder(name, run.id)) {
            await kanban.abort(record.ticket, reason);
        }

        removeWorktree(config.repo, run.worktree);
        writeRecord(config, {
            ...record,
            run: undefined,
            attempts: run.unreachable ? record.attempts : { ...record.attempts, [run.status]: (record.attempts[run.status] ?? 0) + 1 },
        });
        notify(config, 'warn', `${record.ticket}: ${reason}, so its hold was aborted`);
        recovered.push(record.ticket);
    }

    return recovered;
}

/** Worktrees kept for a merge conflict go once the original ticket is no longer blocked by it. */
async function cleanUpConflicts(config: Config, kanban: Kanban): Promise<void> {
    for (const record of allRecords(config).filter((record) => record.conflicts.length > 0)) {
        if ((await kanban.view(record.ticket)).blocked) {
            continue;
        }

        for (const conflict of record.conflicts) {
            removeWorktree(config.repo, conflict.worktree);
            deleteBranch(config.repo, conflict.branch);
        }

        writeRecord(config, { ...readRecord(config, record.ticket), conflicts: [] });
    }
}
