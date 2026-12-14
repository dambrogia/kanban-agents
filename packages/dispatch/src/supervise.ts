import type { Config } from '#src/config';
import { runAgent } from '#src/agent';
import { addWorktree, branchOf, commitAll, deleteBranch, fetch, merge, removeWorktree } from '#src/git';
import { notify, runHook } from '#src/hooks';
import { ConfigError, KanbanError } from '#src/errors';
import { Kanban, serverUrl, type BoardInfo, type Ticket } from '#src/kanban';
import { promptFor, promptPath, render, statusSettings, type Prompt } from '#src/prompt';
import { backOff, paths, readRecord, withLock, writeRecord } from '#src/state';

/** The server's limit for an agent token. */
const MAX_AGENT_MINUTES = 24 * 60;

/** The server takes lowercase letters, digits and dashes, at most 64, for run IDs and agent names. */
export function plainName(name: string): string {
    const plain = name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+/, '').slice(0, 64);
    return plain === '' ? 'agent' : plain;
}

export type Outcome = 'moved' | 'failed' | 'blocked' | 'waiting' | 'conflict' | 'paused' | 'no-prompt';

/**
 * One run of one ticket, from worktree to merge. The tick pops and holds the ticket, then starts one of these.
 * The hold keeps the agent's move from taking effect until the work is merged: then it is committed, otherwise aborted.
 */
export async function supervise(config: Config, id: string, runId: string): Promise<Outcome> {
    const kanban = new Kanban(config);
    const ticket = kanban.view(id);
    const board = kanban.boardOf(id);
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
        kanban.abort(id, reason);
        kanban.block(id, { reason });
        notify(config, 'error', `${id}: ${reason}`);
        return done('no-prompt');
    }

    // the run gets its own token, which only changes this ticket while the run holds it, and the ones it creates.
    // Everything that runs in the worktree or the repo after the agent gets that token or none, never the dispatcher's
    const agentToken = kanban.agentToken(id, plainName(runId), plainName(prompt.agent ?? 'agent'),
        Math.min(MAX_AGENT_MINUTES, Math.ceil((prompt.timeoutMinutes ?? config.timeoutMinutes) + 10)));
    const branch = branchOf(id);
    const worktree = paths(config).worktree(id, runId);
    const log = paths(config).log(id, runId);
    const env = {
        KANBAN_TICKET: id,
        KANBAN_BOARD: id.slice(0, id.lastIndexOf('-')),
        KANBAN_STATUS: ticket.status,
        KANBAN_URL: serverUrl(config),
        KANBAN_WORKTREE: worktree,
        KANBAN_RUN_LOG: log,
    };
    const runEnv = { ...env, KANBAN_TOKEN: agentToken };

    if (config.remote !== undefined) {
        await withLock(paths(config).lock('merge'), () => fetch(config.repo, config.remote!, config.baseBranch));
    }

    addWorktree(config.repo, worktree, branch, config.baseBranch, config.remote);

    const setup = runHook(config, 'setup', worktree, runEnv);
    const result = setup === 0
        ? await runAgent(config, prompt, render(prompt.text, ticket, board), worktree, log, runEnv,
            () => kanban.heartbeat(id))
        : undefined;

    if (result?.failure === 'usage' || result?.failure === 'auth') {
        const reason = `${result.failure === 'auth' ? 'The agent login expired' : 'Usage limit reached'} during the run`;
        backOff(config);
        kanban.abort(id, reason);
        removeWorktree(config.repo, worktree);
        notify(config, result.failure === 'auth' ? 'critical' : 'warn', `${reason} of ${id}. Paused for ${config.backoffMinutes} min. Log: ${log}`);
        return done('paused');
    }

    const after = setup === 0 ? runHook(config, 'after', worktree, { ...runEnv, KANBAN_RUN_EXIT: String(result?.code ?? 1) }) : 1;
    commitAll(worktree, `${id}: ${ticket.status} (run ${runId})`);

    const why = setup !== 0
        ? 'the setup hook failed'
        : result!.timedOut ? 'the run timed out' : after !== 0 ? 'the after hook failed, so nothing was merged' : undefined;

    // a rejected run is not merged, but its branch stays until the next run of this ticket resets it
    const merged = after === 0 && setup === 0
        ? await withLock(paths(config).lock('merge'), () => merge(config.repo, branch, config.baseBranch, `Merge ${branch}: ${ticket.status} (run ${runId})`, config.remote))
        : undefined;

    if (merged !== undefined && ! merged.merged && 'conflicts' in merged) {
        fileConflict(config, kanban, ticket, branch, worktree, merged.conflicts);
        return done('conflict');
    }

    if (merged !== undefined && 'error' in merged) {
        notify(config, 'error', `${id}: could not merge ${branch} into ${config.baseBranch}: ${merged.error}`);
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

    return done(settle(config, kanban, board, ticket, log,
        why ?? mergeFailed ?? (result!.code !== 0 ? `the agent exited with ${result!.code}` : undefined)));
}

/** Commits the agent's move if the run did its job. Otherwise aborts it, and retries later or hands it to a person. */
function settle(config: Config, kanban: Kanban, board: BoardInfo, before: Ticket, log: string, failure: string | undefined): Outcome {
    const now = kanban.view(before.id);
    const record = readRecord(config, before.id);

    if (failure === undefined && now.pendingMove !== null) {
        try {
            kanban.commit(before.id);
            writeRecord(config, { ...record, attempts: {} });
            arrive(config, kanban, board, before.id);
            return 'moved';
        } catch (error) {
            if (! (error instanceof KanbanError && error.code === 2)) {
                throw error;
            }

            // the work is merged, so this isn't the run's fault: it goes again once the move fits
            kanban.abort(before.id, `The move to ${now.pendingMove.to} no longer fits: ${error.message}`);
            notify(config, 'info', `${before.id}: the move to ${now.pendingMove.to} no longer fits, so it stays in ${before.status}`);
            return 'failed';
        }
    }

    // blocking itself is a valid result: the agent said what it waits on
    if (failure === undefined && now.blocked) {
        kanban.abort(before.id, 'The agent blocked the ticket');

        // a blocker that isn't a ticket is something only a person can do
        const asks = now.blockedBy.filter((blocker) => blocker.ticket === undefined && blocker.blocking
            && ! before.blockedBy.some((earlier) => earlier.at === blocker.at));

        for (const blocker of asks) {
            notify(config, 'action', `${before.id} "${before.title}" is waiting on you: ${blocker.reason ?? 'no reason given'}`);
        }

        return 'blocked';
    }

    // so is asking to come back later, with a delay: the agent said there is nothing to do yet
    if (failure === undefined && now.waitUntil !== null && now.waitUntil !== before.waitUntil
        && Date.parse(now.waitUntil) > Date.now()) {
        kanban.abort(before.id, `The agent asked to run again after ${now.waitUntil}`);
        return 'waiting';
    }

    const attempts = (record.attempts[before.status] ?? 0) + 1;
    const reason = failure ?? 'the agent did not move the ticket';
    writeRecord(config, { ...record, attempts: { ...record.attempts, [before.status]: attempts } });
    kanban.abort(before.id, `The run failed because ${reason}. Log: ${log}`);

    if (attempts >= config.maxAttempts) {
        kanban.block(before.id, { reason: `${attempts} runs in ${before.status} failed, the last because ${reason}. Log: ${log}` });
        notify(config, 'error', `${before.id} is blocked after ${attempts} failed runs in ${before.status}: ${reason}`);
        return 'failed';
    }

    kanban.delay(before.id, config.retryDelayMinutes * attempts);
    return 'failed';
}

/**
 * After a move: assigns the new status's agent if the move named nobody, and tells a person when the ticket now
 * waits on them, in a status agents don't get.
 */
function arrive(config: Config, kanban: Kanban, board: BoardInfo, id: string): void {
    const ticket = kanban.view(id);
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
        kanban.assign(id, [agent]);
    }

    if (kanban.statuses(board.id).find((status) => status.id === ticket.status)?.queued === false) {
        notify(config, 'action', `${id} "${ticket.title}" is waiting on you in ${ticket.status}`);
    }
}

/** Files the conflict as a ticket and blocks the original by it. The worktree stays for whoever resolves it. */
function fileConflict(config: Config, kanban: Kanban, ticket: Ticket, branch: string, worktree: string, files: string[]): void {
    const conflict = kanban.create(config.conflicts.board, {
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
    kanban.abort(ticket.id, `Merge conflict with ${config.baseBranch}, filed as ${conflict.id}`);
    kanban.block(ticket.id, { ticket: conflict.id, reason: `Merge conflict with ${config.baseBranch}` });

    const record = readRecord(config, ticket.id);
    writeRecord(config, { ...record, conflicts: [...record.conflicts, { ticket: conflict.id, worktree, branch }] });
    notify(config, 'warn', `${ticket.id} could not be merged into ${config.baseBranch}. Filed ${conflict.id}`);
}
