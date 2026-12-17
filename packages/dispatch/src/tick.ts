import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '#src/config';
import { deleteBranch, pull, removeWorktree } from '#src/git';
import { notify } from '#src/hooks';
import { ConfigError, KanbanError } from '#src/errors';
import { holder, Kanban } from '#src/kanban';
import { statusSettings } from '#src/prompt';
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

    // so what others merged, such as prompts kept in the repo, is used from now on
    if (config.remote !== undefined && ! fs.existsSync(paths(config).pause())) {
        const failed = await withLock(paths(config).lock('merge'), () => pull(config.repo, config.remote!, config.baseBranch));

        if (failed !== undefined) {
            await notify(config, 'warn', `Could not update ${config.baseBranch} from ${config.remote}, so runs use what is checked out: ${failed}`);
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
                const outside = await kanban.outOfScope(group.boards);

                // the server would refuse the pop: say why, and go on with the other groups
                if (outside.length > 0) {
                    await notify(config, 'error', `${name} may not take tickets on ${outside.join(', ')}, so the group of ${group.boards.join(', ')} is skipped. `
                        + 'Create its token with --boards for every board of its groups');
                    continue;
                }

                for (let ticket = await kanban.pop(group.boards, group.maxTaken); ticket !== null; ticket = await kanban.pop(group.boards, group.maxTaken)) {
                    const record = readRecord(config, ticket.id);
                    const uuid = randomUUID();
                    const runId = uuid.slice(0, 8);
                    const run = { id: runId, uuid, status: ticket.status, worktree: paths(config).worktree(ticket.id, runId), startedAt: new Date().toISOString() };

                    // recorded first, with this process, so a hold whose answer never arrives is still recovered
                    writeRecord(config, { ...record, run: { ...run, pid: process.pid, held: false } });
                    // until the run commits or aborts, the agent's moves are only recorded
                    await kanban.hold(ticket.id, holder(name, runId), await runDetails(config, kanban, ticket, uuid, record.attempts[ticket.status] ?? 0));
                    const child = start(config, ticket.id, runId);
                    writeRecord(config, { ...record, run: { ...run, pid: child.pid!, held: true } });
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
            await notify(config, 'critical', `The kanban server can't be reached: ${error.message}. Paused for ${config.backoffMinutes} min`, { fallback: true });
            return { started, recovered, skipped: 'unreachable' };
        }

        return { started, recovered };
    });

    if (wait) {
        // started unref'd, so a tick from cron can exit and leave them running: waiting has to keep this process alive
        children.forEach((child) => child.ref());
        await Promise.all(children.map((child) => new Promise((done) => child.exitCode !== null ? done(null) : child.on('exit', done))));
    }

    return result;
}

/**
 * What the server records about a run when it starts: the agent and the model its status is set to run with, and
 * which attempt this is. A statuses.json that can't be read leaves them out, as the run then fails on it anyway.
 */
async function runDetails(config: Config, kanban: Kanban, ticket: { id: string; status: string }, id: string, failed: number) {
    let settings: ReturnType<typeof statusSettings> = {};

    try {
        settings = statusSettings(config, await kanban.boardOf(ticket.id), ticket.status);
    } catch (error) {
        if (! (error instanceof ConfigError)) {
            throw error;
        }
    }

    const model = settings.model ?? config.model;

    return { id, ...(settings.agent === undefined ? {} : { agent: settings.agent }), ...(model === undefined ? {} : { model }), attempt: failed + 1 };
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
 * Runs whose supervisor died, or that never started: abort the hold, count a failed attempt, and remove the worktree.
 * A run that stopped because the server couldn't be reached isn't the ticket's fault, so it doesn't count. Holds are
 * matched by run, so a hold made with an earlier token of this dispatcher is found too: the server only lets the
 * token that made it abort it, so the owner has to.
 */
async function recover(config: Config, kanban: Kanban, name: string): Promise<string[]> {
    const recovered: string[] = [];

    for (const record of allRecords(config)) {
        const run = record.run;

        // a run still being held when recovery starts was left by an earlier tick: recovery runs under the tick's lock
        if (run === undefined || (run.held !== false && isAlive(run.pid))) {
            continue;
        }

        const ticket = await kanban.view(record.ticket);
        const stopped = run.unreachable
            ? `The run ${run.id} stopped because the kanban server couldn't be reached`
            : run.held === false ? `The run ${run.id} never started` : `The run ${run.id} stopped without finishing`;
        let count = ! run.unreachable;
        let done: string;

        const forbidden = (error: unknown) => error instanceof KanbanError && error.code === 7;
        // the owner narrowed this token's boards since the run started: only the owner can end it now
        const outside = (await kanban.outOfScope([ticket.board])).length > 0;
        const ownerOnly = (why: string) => `but ${why}, which only the owner can abort now: kanban dispatch abort ${record.ticket} --reason "…"`;

        if (ticket.hold?.by.endsWith(`:${run.id}`)) {
            try {
                await kanban.abort(record.ticket, stopped, run.unreachable ? 'unreachable' : 'lost');
                done = 'so its hold was aborted';
            } catch (error) {
                if (! forbidden(error)) {
                    throw error;
                }

                count = false;
                done = outside
                    ? ownerOnly(`this dispatcher's token no longer covers its board, ${ticket.board}`)
                    : ownerOnly(`it is held by an earlier token of this dispatcher (${ticket.hold.by})`);
            }
        } else if (run.held === false && ticket.hold === null && ticket.takenAt !== null) {
            count = false;

            try {
                // popped, but the hold never happened, or its answer never came
                await kanban.release(record.ticket);
                done = 'so it was released';
            } catch (error) {
                if (! forbidden(error)) {
                    throw error;
                }

                done = ownerOnly(outside ? `this dispatcher's token no longer covers its board, ${ticket.board}` : 'this dispatcher\'s token may not release it');
            }
        } else {
            done = ticket.hold === null ? 'and it was no longer held' : `and someone else holds it now (${ticket.hold.by})`;
        }

        removeWorktree(config.repo, run.worktree);
        writeRecord(config, {
            ...record,
            run: undefined,
            attempts: count ? { ...record.attempts, [run.status]: (record.attempts[run.status] ?? 0) + 1 } : record.attempts,
        });
        // the server takes no event about a ticket on a board this token doesn't cover: the message names it anyway
        await notify(config, ! done.includes('only the owner') ? 'warn' : outsideLevel(done), `${record.ticket}: ${stopped}, ${done}`, outside ? {} : { ticket: record.ticket });
        recovered.push(record.ticket);
    }

    return recovered;
}

/** A token that no longer covers the board is a setup mistake: error. A rotated token is expected: the owner acts. */
function outsideLevel(done: string): 'error' | 'action' {
    return done.includes('no longer covers') ? 'error' : 'action';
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
