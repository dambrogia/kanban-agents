import * as fs from 'node:fs';
import Database from 'better-sqlite3';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import { type Actor, type Kanban, type Run, type RunFilter, type RunUsage } from '@kanban-agents/core';
import { backend, tempKanban, tempStorage } from './support/kanban.js';

const dispatcherActor: Actor = { tokenId: 'd1', name: 'dispatch-dev', role: 'dispatcher', scope: null };
const RUN = '4f6c2c4e-0b8e-4c63-9a53-8b6d2a2f0a11';

const usage: RunUsage = {
    agentMs: 61_000,
    apiMs: 50_000,
    turns: 7,
    sessionId: 'session-1',
    tokens: { input: 100, output: 200, cacheRead: 3_000, cacheWrite: 400 },
    costUsd: 0.25,
    models: [
        { model: 'claude-opus', input: 90, output: 150, cacheRead: 2_000, cacheWrite: 300, costUsd: 0.2 },
        { model: 'claude-haiku', input: 10, output: 50, cacheRead: 1_000, cacheWrite: 100, costUsd: 0.05 },
    ],
};

async function setup(change?: Parameters<typeof tempKanban>[0]) {
    const made = await tempKanban(change);
    const kanban = made.kanban;
    const dispatcher = kanban.as(dispatcherActor);
    const run = (id: string) => made.storage.transaction((tx) => tx.runs.get(id), { readonly: true });

    // where the store is, for reading its tables as they are
    const database = (JSON.parse(fs.readFileSync(made.configFile, 'utf8')) as { database: string }).database;

    return { ...made, kanban, dispatcher, run, database };
}

/** The log table's own columns, as the store copied them, from either database. */
async function logColumns(database: string): Promise<{ type: string; role: string | null; run: string | null; hitl: string | null }[]> {
    const query = 'SELECT type, role, run, hitl FROM ticket_log ORDER BY seq';

    if (backend === 'sqlite') {
        const sqlite = new Database(database, { readonly: true });

        try {
            return sqlite.prepare(query).all() as never;
        } finally {
            sqlite.close();
        }
    }

    const sql = postgres(database, { max: 1 });

    try {
        return (await sql.unsafe(query)).map((row) => ({ ...row })) as never;
    } finally {
        await sql.end();
    }
}

async function take(kanban: Kanban) {
    await kanban.createTicket('development', { title: 'Fix login', priority: 1, status: 'ready' });
    await kanban.pop(['development']);
}

describe('a hold', () => {
    it('writes the run with what it was told, still open', async () => {
        const { kanban, dispatcher, run } = await setup();
        await take(kanban);
        const { ticket } = await dispatcher.hold('DEV-1', 'dispatch-dev:4f6c2c4e', { id: RUN, agent: 'builder', model: 'opus', attempt: 2 });

        expect(ticket.hold).toMatchObject({ by: 'dispatch-dev:4f6c2c4e', run: RUN });
        expect(await run(RUN)).toEqual({
            id: RUN, ticket: 'DEV-1', board: 'development', dispatcher: 'dispatch-dev', holder: 'dispatch-dev:4f6c2c4e', startStatus: 'ready',
            agent: 'builder', model: 'opus', attempt: 2, startedAt: ticket.hold!.at,
            endedAt: null, endStatus: null, outcome: null, agentMs: null, apiMs: null, turns: null, sessionId: null,
            inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, models: [],
        });
    });

    it('still writes one without run details, with an id the server made', async () => {
        const { kanban, run } = await setup();
        await take(kanban);
        const { ticket } = await kanban.hold('DEV-1', 'run-1');

        expect(ticket.hold!.run).toMatch(/^[0-9a-f-]{36}$/);
        expect(await run(ticket.hold!.run!)).toMatchObject({ ticket: 'DEV-1', agent: null, model: null, attempt: null, endedAt: null });
    });

    it('leaves no run behind when it fails', async () => {
        const { kanban, storage } = await setup();
        await take(kanban);
        await kanban.hold('DEV-1', 'run-1');
        await expect(kanban.hold('DEV-1', 'run-2')).rejects.toThrow(/already held/);

        expect(await storage.transaction((tx) => tx.runs.list({}), { readonly: true })).toHaveLength(1);
    });
});

describe('a commit', () => {
    it('completes the run as moved when it applied a move, with the usage and its models', async () => {
        const { kanban, run } = await setup();
        await take(kanban);
        await kanban.hold('DEV-1', 'run-1', { id: RUN });
        await kanban.move('DEV-1', 'in-progress');
        await kanban.commit('DEV-1', usage);

        expect(await run(RUN)).toMatchObject({
            endedAt: expect.any(String), endStatus: 'in-progress', outcome: 'moved', agentMs: 61_000, apiMs: 50_000, turns: 7, sessionId: 'session-1',
            inputTokens: 100, outputTokens: 200, cacheReadTokens: 3_000, cacheWriteTokens: 400, costUsd: 0.25,
            models: [
                { model: 'claude-haiku', input: 10, output: 50, cacheRead: 1_000, cacheWrite: 100, costUsd: 0.05 },
                { model: 'claude-opus', input: 90, output: 150, cacheRead: 2_000, cacheWrite: 300, costUsd: 0.2 },
            ],
        });
    });

    it('completes it as committed without a move, and leaves unknown numbers null, not 0', async () => {
        const { kanban, run } = await setup();
        await take(kanban);
        await kanban.hold('DEV-1', 'run-1', { id: RUN });
        await kanban.commit('DEV-1');

        expect(await run(RUN)).toMatchObject({
            endStatus: 'ready', outcome: 'committed', agentMs: null, apiMs: null, turns: null, sessionId: null,
            inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, models: [],
        });
    });
});

describe('an abort', () => {
    it('completes the run as aborted, in the status the ticket stayed in', async () => {
        const { kanban, run } = await setup();
        await take(kanban);
        await kanban.hold('DEV-1', 'run-1', { id: RUN });
        await kanban.move('DEV-1', 'in-progress');
        await kanban.abort('DEV-1', 'stopped');

        expect(await run(RUN)).toMatchObject({ endedAt: expect.any(String), endStatus: 'ready', outcome: 'aborted', costUsd: null });
    });

    it('takes an outcome and the usage', async () => {
        const { kanban, run } = await setup();
        await take(kanban);
        await kanban.hold('DEV-1', 'run-1', { id: RUN });
        await kanban.abort('DEV-1', 'timed out', { outcome: 'timed-out', usage: { agentMs: 5_000 } });

        expect(await run(RUN)).toMatchObject({ outcome: 'timed-out', agentMs: 5_000, costUsd: null, inputTokens: null, models: [] });
    });

    it('ends a second run of the ticket on its own row', async () => {
        const { kanban, run } = await setup();
        await take(kanban);
        await kanban.hold('DEV-1', 'run-1', { id: RUN });
        await kanban.abort('DEV-1', 'failed', { outcome: 'failed' });
        await kanban.pop(['development']);
        const second = (await kanban.hold('DEV-1', 'run-2', { attempt: 2 })).ticket.hold!.run!;
        await kanban.commit('DEV-1');

        expect(await run(RUN)).toMatchObject({ outcome: 'failed' });
        expect(await run(second)).toMatchObject({ outcome: 'committed', attempt: 2 });
    });
});

describe('the end of a run', () => {
    it('is only written once: a second one is ignored', async () => {
        const { kanban, storage, run } = await setup();
        await take(kanban);
        await kanban.hold('DEV-1', 'run-1', { id: RUN });
        await kanban.commit('DEV-1', usage);
        const before = await run(RUN);

        const again = await storage.transaction((tx) => tx.runs.end(RUN, { at: '2030-01-01T00:00:00.000Z', status: 'done', outcome: 'lost', usage: { costUsd: 9, models: [{ model: 'x', input: 1, output: 1, cacheRead: 1, cacheWrite: 1, costUsd: 9 }] } }));

        expect(again).toBe(false);
        expect(await run(RUN)).toEqual(before);
    });

    it('is not written for a run that does not exist', async () => {
        const { storage } = await setup();

        expect(await storage.transaction((tx) => tx.runs.end('nope', { at: '2030-01-01T00:00:00.000Z', status: 'done', outcome: 'lost' }))).toBe(false);
    });
});

describe('listing runs', () => {
    async function many() {
        const made = await setup((value) => {
            value.boards.support = { ...value.boards.development, id: 'support', prefix: 'SUP' };
        });
        const { kanban, storage } = made;
        const ids: string[] = [];

        for (const board of ['development', 'support']) {
            const { ticket } = await kanban.createTicket(board, { title: 'a', priority: 1, status: 'ready' });
            await kanban.pop([board]);
            ids.push((await kanban.hold(ticket.id, 'h', {})).ticket.hold!.run!);
            await kanban.abort(ticket.id, 'x', { outcome: 'failed' });
            await kanban.pop([board]);
            ids.push((await kanban.hold(ticket.id, 'h', {})).ticket.hold!.run!);
        }

        const list = (filter: RunFilter) => storage.transaction((tx) => tx.runs.list(filter), { readonly: true });

        return { ...made, ids, list };
    }

    it('filters by board, ticket, outcome, status, time and whether they are open', async () => {
        const { list, ids } = await many();
        const ofIds = async (filter: RunFilter) => (await list(filter)).map((run) => run.id);

        expect(await ofIds({})).toHaveLength(4);
        expect((await ofIds({ board: 'support' })).sort()).toEqual([ids[2], ids[3]].sort());
        expect((await ofIds({ ticket: 'DEV-1' })).sort()).toEqual([ids[0], ids[1]].sort());
        expect((await ofIds({ outcome: 'failed' })).sort()).toEqual([ids[0], ids[2]].sort());
        expect((await ofIds({ open: true })).sort()).toEqual([ids[1], ids[3]].sort());
        expect(await ofIds({ status: 'ready' })).toHaveLength(4);
        expect(await ofIds({ status: 'in-progress' })).toEqual([]);
        expect(await ofIds({ since: '2999-01-01T00:00:00.000Z' })).toEqual([]);
        expect(await ofIds({ until: '2000-01-01T00:00:00.000Z' })).toEqual([]);
        expect(await ofIds({ until: '2999-01-01T00:00:00.000Z' })).toHaveLength(4);
    });

    it('pages by start time and id, and takes a limit', async () => {
        const { list } = await many();
        const all = await list({});
        const first = await list({ limit: 3 });
        const rest = await list({ after: { startedAt: first.at(-1)!.startedAt, id: first.at(-1)!.id } });

        expect(first).toHaveLength(3);
        expect([...first, ...rest]).toEqual(all);
        expect(all.map((run) => [run.startedAt, run.id])).toEqual([...all.map((run) => [run.startedAt, run.id])].sort());
    });
});

describe('an export and an import', () => {
    it('keep the runs and their models, ended or not', async () => {
        const { kanban, storage } = await setup();
        await take(kanban);
        await kanban.hold('DEV-1', 'run-1', { id: RUN, agent: 'builder', model: 'opus', attempt: 1 });
        await kanban.commit('DEV-1', usage);
        await kanban.pop(['development']);
        await kanban.hold('DEV-1', 'run-2');

        const exported = await storage.longRead((tx) => tx.exports.runs(undefined, 100));
        const { storage: target } = await tempStorage();
        await target.transaction((tx) => tx.exports.putRuns(exported));
        const imported = await target.transaction((tx) => tx.exports.runs(undefined, 100), { readonly: true });

        expect(exported).toHaveLength(2);
        expect(exported[0]!.models).toHaveLength(2);
        expect(imported).toEqual(exported);
        expect(await target.transaction((tx) => tx.runs.get(RUN), { readonly: true })).toEqual(exported.find((run: Run) => run.id === RUN));
    });

    it('reads in pages', async () => {
        const { kanban, storage } = await setup();
        await take(kanban);

        for (let n = 0; n < 3; n += 1) {
            await kanban.hold('DEV-1', `run-${n}`);
            await kanban.abort('DEV-1', 'again');
            await kanban.pop(['development']);
        }

        const first = await storage.longRead((tx) => tx.exports.runs(undefined, 2));
        const rest = await storage.longRead((tx) => tx.exports.runs(first.at(-1), 2));

        expect([...first, ...rest]).toHaveLength(3);
        expect(new Set([...first, ...rest].map((run) => run.id)).size).toBe(3);
    });
});

describe('who wrote a log entry', () => {
    const agentFor = (kanban: Kanban, run: string, holdAt: string, name = 'builder') =>
        kanban.as({ tokenId: 'a1', name: `${name} (DEV-1 r1)`, role: 'agent', scope: { ticket: 'DEV-1', agent: name, run, holdAt } });

    it('records the role, and for an agent its agent and run', async () => {
        const { kanban, dispatcher, run } = await setup();
        await take(dispatcher);
        const { ticket } = await dispatcher.hold('DEV-1', 'run-1', { id: RUN });
        const agent = agentFor(kanban, RUN, ticket.hold!.at);
        await agent.comment('DEV-1', 'builder', 'working on it');
        await agent.move('DEV-1', 'in-progress', { comment: 'done' });
        await dispatcher.commit('DEV-1');
        await kanban.as({ tokenId: 'h1', name: 'human', role: 'human', scope: null }).comment('DEV-1', 'human', 'thanks');

        const log = await kanban.log('DEV-1');
        const of = (type: string) => log.filter((entry) => entry.type === type);

        expect(of('take')[0]).toMatchObject({ role: 'dispatcher' });
        expect(of('take')[0]).not.toHaveProperty('agent');
        expect(of('hold')[0]).toMatchObject({ role: 'dispatcher' });
        expect(of('comment')[0]).toMatchObject({ role: 'agent', agent: 'builder', run: RUN, comment: 'working on it' });
        expect(of('pending-move')[0]).toMatchObject({ role: 'agent', agent: 'builder', run: RUN });
        expect(of('comment')[1]).toMatchObject({ role: 'human', comment: 'thanks' });
        expect(of('comment')[1]).not.toHaveProperty('run');
        expect((await run(RUN))!.outcome).toBe('moved');
    });

    it('leaves them out when the caller is trusted, without a token', async () => {
        const { kanban: trusted } = await tempKanban();
        await trusted.createTicket('development', { title: 'a', priority: 1 });

        expect((await trusted.log('DEV-1'))[0]).not.toHaveProperty('role');
    });
});

describe('a move where people handle the work', () => {
    const setupHitl = () => setup((value) => {
        value.boards.development.columns.review.statuses['in-review'].hitl = 'on-error';
        value.boards.development.columns.todo.statuses.backlog.hitl = 'by-design';
    });

    it('records the kind of the status it moved into, and none for other moves', async () => {
        const { kanban } = await setupHitl();
        const owner = kanban.as({ tokenId: 'h1', name: 'human', role: 'human', scope: null });
        await owner.createTicket('development', { title: 'a', priority: 1, status: 'ready' });
        await owner.move('DEV-1', 'in-progress');
        await owner.move('DEV-1', 'in-review');
        await owner.move('DEV-1', 'in-progress');
        await owner.move('DEV-1', 'ready');
        await owner.move('DEV-1', 'backlog');

        const moves = (await owner.log('DEV-1')).filter((entry) => entry.type === 'move');

        expect(moves.map((entry) => ('hitl' in entry ? entry.hitl : undefined))).toEqual([undefined, 'on-error', undefined, undefined, 'by-design']);
    });

    it('records it on a ticket filed straight into such a status, with who filed it', async () => {
        const { kanban } = await setupHitl();
        const owner = kanban.as({ tokenId: 'h1', name: 'human', role: 'human', scope: null });
        await owner.createTicket('development', { title: 'a', priority: 1, status: 'backlog' });
        await owner.createTicket('development', { title: 'b', priority: 1, status: 'ready' });

        expect((await owner.log('DEV-1'))[0]).toMatchObject({ type: 'create', hitl: 'by-design', role: 'human' });
        expect((await owner.log('DEV-2'))[0]).not.toHaveProperty('hitl');
    });

    it('records it on the move a commit applies', async () => {
        const { kanban } = await setupHitl();
        await kanban.createTicket('development', { title: 'a', priority: 1, status: 'ready' });
        await kanban.move('DEV-1', 'in-progress');
        await kanban.pop(['development']);
        await kanban.hold('DEV-1', 'run-1');
        await kanban.move('DEV-1', 'in-review');
        await kanban.commit('DEV-1');

        const log = await kanban.log('DEV-1');

        expect(log.filter((entry) => entry.type === 'move').at(-1)).toMatchObject({ to: 'in-review', hitl: 'on-error' });
        expect(log.find((entry) => entry.type === 'pending-move')).not.toHaveProperty('hitl');
    });

    it('copies hitl, run and role to the log table, and an export carries them in the entry', async () => {
        const { kanban, dispatcher, storage, database } = await setupHitl();
        await dispatcher.createTicket('development', { title: 'a', priority: 1, status: 'ready' });
        await kanban.move('DEV-1', 'in-progress');
        await dispatcher.pop(['development']);
        const { ticket } = await dispatcher.hold('DEV-1', 'run-1', { id: RUN });
        const agent = kanban.as({ tokenId: 'a1', name: 'builder (DEV-1 r1)', role: 'agent', scope: { ticket: 'DEV-1', agent: 'builder', run: RUN, holdAt: ticket.hold!.at } });
        await agent.comment('DEV-1', 'builder', 'hi');
        await agent.move('DEV-1', 'in-review');
        await dispatcher.commit('DEV-1');

        const rows = await logColumns(database);
        expect(rows).toContainEqual({ type: 'comment', role: 'agent', run: RUN, hitl: null });
        // the dispatcher's entries for the run point at it too, so a landing in on-error leads to the run that caused it
        expect(rows).toContainEqual({ type: 'move', role: 'dispatcher', run: RUN, hitl: 'on-error' });
        expect(rows).toContainEqual({ type: 'hold', role: 'dispatcher', run: RUN, hitl: null });
        expect(rows).toContainEqual({ type: 'commit', role: 'dispatcher', run: RUN, hitl: null });
        expect(rows).toContainEqual({ type: 'take', role: 'dispatcher', run: null, hitl: null });

        const exported = await storage.longRead((tx) => tx.exports.log(0, 100));
        const { storage: target, database: targetDatabase } = await tempStorage();
        await target.transaction(async (tx) => {
            await tx.insert((await storage.transaction((read) => read.ticket('DEV-1'), { readonly: true }))!, []);
            await tx.exports.putLog(exported.map(({ seq: _seq, ...record }) => record));
        });

        expect(await logColumns(targetDatabase)).toEqual(rows);
        expect((await target.transaction((tx) => tx.log('DEV-1'), { readonly: true })).find((entry) => entry.type === 'comment')).toMatchObject({ role: 'agent', agent: 'builder', run: RUN });
    });
});
