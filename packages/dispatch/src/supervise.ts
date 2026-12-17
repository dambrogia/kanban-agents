import { ApiError, KanbanClient, clientSettings } from '@kanban-agents/client';
import type { Config } from '#src/config';
import { runAgent } from '#src/agent';
import { addWorktree, branchOf, commitAll, deleteBranch, fetch, merge, removeWorktree } from '#src/git';
import { notify, runHook } from '#src/hooks';
import { ConfigError, KanbanError } from '#src/errors';
import type { RunUsageInput } from '@kanban-agents/client';
import { Kanban, serverUrl, type BoardInfo, type Ticket } from '#src/kanban';
import { promptFor, promptPath, render, statusSettings, type Prompt } from '#src/prompt';
import { backOff, paths, readRecord, withLock, writeRecord } from '#src/state';
import { usageFromFile } from '#src/usage';
import { checkTicketDir, syncTicketFiles, TicketFilesError, ticketDir, writeTicketFiles, type Manifest } from '#src/ticket-files';

/** The server's limit for an agent token. */
const MAX_AGENT_MINUTES = 24 * 60;

/** The server takes lowercase letters, digits and dashes, at most 64, for run IDs and agent names. */
export function plainName(name: string): string {
    const plain = name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+/, '').slice(0, 64);
    return plain === '' ? 'agent' : plain;
}

export type Outcome = 'moved' | 'failed' | 'blocked' | 'waiting' | 'conflict' | 'paused' | 'unreachable' | 'no-prompt';

/**
 * One run of one ticket, from worktree to merge. The tick pops and holds the ticket, then starts one of these.
 * The hold keeps the agent's move from taking effect until the work is merged: then it is committed, otherwise aborted.
 *
 * If the server can't be reached at any point, the run stops where it is and the dispatcher backs off. The hold
 * stays, and the next tick after the server is back aborts it without counting a failed attempt.
 */
export async function supervise(config: Config, id: string, runId: string): Promise<Outcome> {
    try {
        return await run(config, id, runId);
    } catch (error) {
        // the dispatcher's calls fail as KanbanError, the agent token's (the ticket files) as ApiError.
        // A server error counts as unreachable too: it isn't the run's fault
        const unreachable = (error instanceof KanbanError && error.unreachable)
            || (error instanceof ApiError && ((error.status === 0 && error.error === 'ConnectionError') || error.status >= 500));

        if (! unreachable) {
            throw error;
        }

        backOff(config);
        const record = readRecord(config, id);
        writeRecord(config, { ...record, ...(record.run === undefined ? {} : { run: { ...record.run, unreachable: true } }) });
        await notify(config, 'critical', `The kanban server can't be reached, during the run of ${id}: ${(error as Error).message}. Paused for ${config.backoffMinutes} min`, { fallback: true });

        return 'unreachable';
    }
}

async function run(config: Config, id: string, runId: string): Promise<Outcome> {
    const kanban = new Kanban(config);
    const ticket = await kanban.view(id);
    const board = await kanban.boardOf(id);
    const done = (outcome: Outcome) => {
        writeRecord(config, { ...readRecord(config, id), run: undefined });
        return outcome;
    };
    let prompt: Prompt | undefined;
    let invalid: string | undefined;

    try {
        prompt = promptFor(config, board, ticket);
    } catch (error) {
        if (! (error instanceof ConfigError)) {
            throw error;
        }
        invalid = error.message;
    }

    if (prompt === undefined) {
        const reason = invalid ?? `No prompt for this status: expected ${promptPath(config, board, ticket)}`;
        await kanban.abort(id, reason, 'no-prompt');
        await kanban.block(id, { reason });
        await notify(config, 'error', `${id}: ${reason}`, { ticket: id });
        return done('no-prompt');
    }

    // the run gets its own token, which only changes this ticket while the run holds it, and the ones it creates.
    // Everything that runs in the worktree or the repo after the agent gets that token or none, never the dispatcher's
    // it has to last through the setup hook, the agent, the after hook and the sync
    const tokenMinutes = (prompt.timeoutMinutes ?? config.timeoutMinutes) + 2 * config.hookTimeoutMinutes + 10;
    const agentToken = await kanban.agentToken(id, plainName(prompt.agent ?? 'agent'),
        Math.min(MAX_AGENT_MINUTES, Math.ceil(tokenMinutes)));
    const url = serverUrl(config);
    const agent = new KanbanClient({ ...clientSettings({ ...process.env, KANBAN_URL: url, KANBAN_TOKEN: agentToken }) });
    const branch = branchOf(id);
    const worktree = paths(config).worktree(id, runId);
    const log = paths(config).log(id, runId);
    const env = {
        KANBAN_TICKET: id,
        KANBAN_BOARD: id.slice(0, id.lastIndexOf('-')),
        KANBAN_STATUS: ticket.status,
        KANBAN_URL: url,
        KANBAN_WORKTREE: worktree,
        KANBAN_RUN_LOG: log,
    };
    const runEnv = { ...env, KANBAN_TOKEN: agentToken, KANBAN_TICKET_DIR: ticketDir(worktree) };

    if (config.remote !== undefined) {
        await withLock(paths(config).lock('merge'), () => fetch(config.repo, config.remote!, config.baseBranch));
    }

    addWorktree(config.repo, worktree, branch, config.baseBranch, config.remote);

    // the agent edits the ticket's markdown and attachments as files; what it changes is sent back after the run
    let manifest: Manifest | undefined;
    let unsafe: string | undefined;

    try {
        manifest = await writeTicketFiles(agent, id, worktree);
    } catch (error) {
        if (! (error instanceof TicketFilesError)) {
            throw error;
        }

        unsafe = error.message;
    }

    const setup = unsafe === undefined ? runHook(config, 'setup', worktree, runEnv) : 1;
    const result = setup === 0
        ? await runAgent(config, prompt, render(prompt.text, ticket, board, ticketDir(worktree)), worktree, log, runEnv,
            () => kanban.heartbeat(id))
        : undefined;

    // what the run used, sent with whichever way it ends. Missing when the agent never started
    const usage = result === undefined ? undefined : usageFromFile(log, result.agentMs);

    if (result?.failure === 'usage' || result?.failure === 'auth') {
        const reason = `${result.failure === 'auth' ? 'The agent login expired' : 'Usage limit reached'} during the run`;
        backOff(config);
        await kanban.abort(id, reason, 'paused', usage);
        removeWorktree(config.repo, worktree);
        await notify(config, result.failure === 'auth' ? 'critical' : 'warn', `${reason} of ${id}. Paused for ${config.backoffMinutes} min. Log: ${log}`, { ticket: id });
        return done('paused');
    }

    const after = setup === 0 ? runHook(config, 'after', worktree, { ...runEnv, KANBAN_RUN_EXIT: String(result?.code ?? 1) }) : 1;
    // only the work of an agent that finished is saved: a timed out or crashed one may have left files half written.
    // Sent while the run still holds the ticket, so the agent's token may write it
    const finished = setup === 0 && result !== undefined && result.code === 0 && ! result.timedOut;
    const synced = finished && manifest !== undefined ? await syncTicketFiles(agent, id, plainName(runId), worktree, manifest) : undefined;

    if (synced?.conflicts.length) {
        await notify(config, 'info', `${id}: ${synced.conflicts.join(', ')} changed during the run as well, so the run's versions were kept beside them`, { ticket: id });
    }

    // the agent may have swapped .kanban for a link since: never commit one
    let committable: string | undefined;

    try {
        checkTicketDir(worktree);
        commitAll(worktree, `${id}: ${ticket.status} (run ${runId})`);
    } catch (error) {
        if (! (error instanceof TicketFilesError)) {
            throw error;
        }

        committable = error.message;
    }

    const why = unsafe ?? committable ?? (setup !== 0
        ? 'the setup hook failed'
        : result!.timedOut ? 'the run timed out'
        : after !== 0 ? 'the after hook failed, so nothing was merged'
        : synced?.failure);

    // a rejected run is not merged, but its branch stays until the next run of this ticket resets it
    const merged = why === undefined
        ? await withLock(paths(config).lock('merge'), () => merge(config.repo, branch, config.baseBranch, `Merge ${branch}: ${ticket.status} (run ${runId})`, config.remote))
        : undefined;

    if (merged !== undefined && ! merged.merged && 'conflicts' in merged) {
        await fileConflict(config, kanban, ticket, branch, worktree, merged.conflicts, usage);
        return done('conflict');
    }

    if (merged !== undefined && 'error' in merged) {
        await notify(config, 'error', `${id}: could not merge ${branch} into ${config.baseBranch}: ${merged.error}`, { ticket: id });
    }

    if (merged?.merged) {
        // after the commit the agent token is revoked, and the merged code is the agent's: no token at all
        runHook(config, 'afterMerge', config.repo, { ...env, KANBAN_TOKEN: '' });
    }

    removeWorktree(config.repo, worktree);

    // kept when the merge failed, so the work isn't lost
    if (merged !== undefined && ! ('error' in merged)) {
        deleteBranch(config.repo, branch);
    }

    const mergeFailed = merged !== undefined && 'error' in merged ? `it could not be merged, and is kept on ${branch}` : undefined;

    return done(await settle(config, kanban, board, ticket, log,
        why ?? mergeFailed ?? (result!.code !== 0 ? `the agent exited with ${result!.code}` : undefined), usage, result?.timedOut === true));
}

/** Commits the agent's move if the run did its job. Otherwise aborts it, and retries later or hands it to a person. */
async function settle(
    config: Config, kanban: Kanban, board: BoardInfo, before: Ticket, log: string, failure: string | undefined, usage: RunUsageInput | undefined, timedOut: boolean,
): Promise<Outcome> {
    const now = await kanban.view(before.id);
    const record = readRecord(config, before.id);

    if (failure === undefined && now.pendingMove !== null) {
        try {
            await kanban.commit(before.id, usage);
            writeRecord(config, { ...record, attempts: {} });
            await arrive(config, kanban, board, before.id);
            return 'moved';
        } catch (error) {
            if (! (error instanceof KanbanError && error.code === 2)) {
                throw error;
            }

            // the work is merged, so this isn't the run's fault: it goes again once the move fits
            await kanban.abort(before.id, `The move to ${now.pendingMove.to} no longer fits: ${error.message}`, 'no-fit', usage);
            await notify(config, 'info', `${before.id}: the move to ${now.pendingMove.to} no longer fits, so it stays in ${before.status}`, { ticket: before.id });
            return 'failed';
        }
    }

    // blocking itself is a valid result: the agent said what it waits on
    if (failure === undefined && now.blocked) {
        await kanban.abort(before.id, 'The agent blocked the ticket', 'blocked', usage);

        // a blocker that isn't a ticket asks a person for something: the server tells them, as the agent blocked it
        return 'blocked';
    }

    // so is asking to come back later, with a delay: the agent said there is nothing to do yet
    if (failure === undefined && now.waitUntil !== null && now.waitUntil !== before.waitUntil
        && Date.parse(now.waitUntil) > Date.now()) {
        await kanban.abort(before.id, `The agent asked to run again after ${now.waitUntil}`, 'retry', usage);
        return 'waiting';
    }

    const attempts = (record.attempts[before.status] ?? 0) + 1;
    const reason = failure ?? 'the agent did not move the ticket';
    writeRecord(config, { ...record, attempts: { ...record.attempts, [before.status]: attempts } });
    await kanban.abort(before.id, `The run failed because ${reason}. Log: ${log}`, timedOut ? 'timed-out' : 'failed', usage);

    if (attempts >= config.maxAttempts) {
        await kanban.block(before.id, { reason: `${attempts} runs in ${before.status} failed, the last because ${reason}. Log: ${log}` });
        await notify(config, 'error', `${before.id} is blocked after ${attempts} failed runs in ${before.status}: ${reason}`, { ticket: before.id });
        return 'failed';
    }

    await kanban.delay(before.id, config.retryDelayMinutes * attempts);
    return 'failed';
}

/**
 * After a move: assigns the new status's agent if the move named nobody, and tells a person when the ticket now
 * waits on them, in a status agents don't get.
 */
async function arrive(config: Config, kanban: Kanban, board: BoardInfo, id: string): Promise<void> {
    const ticket = await kanban.view(id);
    let agent: string | undefined;

    try {
        agent = statusSettings(config, board, ticket.status).agent;
    } catch (error) {
        // the move stands: a broken statuses.json shows up when the next run reads it
        if (! (error instanceof ConfigError)) {
            throw error;
        }
    }

    if (agent !== undefined && ticket.assignees.length === 0) {
        await kanban.assign(id, [agent]);
    }

    // a status where people decide: the server tells them, as the move arrived there
}

/** Files the conflict as a ticket and blocks the original by it. The worktree stays for whoever resolves it. */
async function fileConflict(config: Config, kanban: Kanban, ticket: Ticket, branch: string, worktree: string, files: string[], usage: RunUsageInput | undefined): Promise<void> {
    const conflict = await kanban.create(config.conflicts.board, {
        title: `Merge conflict: ${branch} into ${config.baseBranch}`,
        priority: config.conflicts.priority,
        status: config.conflicts.status,
        tags: { kind: 'merge-conflict' },
        content: [
            `# Merge conflict: ${ticket.id}`,
            '',
            `The run of ${ticket.id} in ${ticket.status} could not be merged. ${ticket.id} is blocked until this ticket is finished.`,
            '',
            `- Repository: ${config.repo}`,
            `- Target branch: ${config.baseBranch}`,
            `- Branch: ${branch}`,
            `- Worktree: ${worktree}`,
            '',
            'Conflicting files:',
            '',
            ...files.map((file) => `- ${file}`),
            '',
        ].join('\n'),
    });

    // the agent's move is discarded: the work it was based on isn't merged
    await kanban.abort(ticket.id, `Merge conflict with ${config.baseBranch}, filed as ${conflict.id}`, 'conflict', usage);
    await kanban.block(ticket.id, { ticket: conflict.id, reason: `Merge conflict with ${config.baseBranch}` });

    const record = readRecord(config, ticket.id);
    writeRecord(config, { ...record, conflicts: [...record.conflicts, { ticket: conflict.id, worktree, branch }] });
    await notify(config, 'warn', `${ticket.id} could not be merged into ${config.baseBranch}. Filed ${conflict.id}`, { ticket: ticket.id });
}
