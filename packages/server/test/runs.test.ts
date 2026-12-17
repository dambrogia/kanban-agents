import { describe, expect, it } from 'vitest';
import { RUN_OUTCOME_VALUES } from '@kanban-agents/api';
import { RUN_OUTCOMES } from '@kanban-agents/core';
import { server } from './support.js';

const RUN_A = '11111111-2222-4333-8444-555555555555';
const RUN_B = '22222222-2222-4333-8444-555555555555';
const RUN_C = '33333333-2222-4333-8444-555555555555';
const usage = {
    agentMs: 1200, apiMs: 900, turns: 3, sessionId: 's-1',
    tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 }, costUsd: 0.5,
    models: [
        { model: 'opus', input: 8, output: 15, cacheRead: 30, cacheWrite: 40, costUsd: 0.45 },
        { model: 'haiku', input: 2, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: 0.05 },
    ],
};

/** DEV-1 has a committed run, DEV-2 an aborted one, and DEV-3 is held with its run open. */
async function world() {
    const { server: started, call } = await server();
    const { human, dispatcher } = started;
    const hold = (id: string, body: unknown) => call(dispatcher, 'POST', `/dispatch/tickets/${id}/hold`, body);

    for (const title of ['a', 'b', 'c']) {
        expect((await call(human, 'POST', '/tickets', { board: 'DEV', title, priority: 1, status: 'ready' })).status).toBe(201);
    }

    for (const id of ['DEV-1', 'DEV-2', 'DEV-3']) {
        expect((await call(dispatcher, 'POST', '/dispatch/pop', { boards: ['DEV'] })).body.id).toBe(id);
    }

    expect((await hold('DEV-1', { by: 'dispatch-test:11111111', run: { id: RUN_A, agent: 'builder', model: 'opus', attempt: 1 } })).status).toBe(200);
    expect((await call(human, 'POST', '/tickets/DEV-1/move', { to: 'in-progress' })).status).toBe(200);
    expect((await call(dispatcher, 'POST', '/dispatch/tickets/DEV-1/commit', { usage })).status).toBe(200);
    expect((await hold('DEV-2', { by: 'dispatch-test:22222222', run: { id: RUN_B } })).status).toBe(200);
    expect((await call(dispatcher, 'POST', '/dispatch/tickets/DEV-2/abort', { reason: 'merge failed', outcome: 'failed', usage: { agentMs: 5 } })).status).toBe(200);
    expect((await hold('DEV-3', { by: 'dispatch-test:33333333', run: { id: RUN_C } })).status).toBe(200);

    return { started, call, human, dispatcher, hold };
}

describe('runs', () => {
    it('lists the same outcomes as core', () => {
        expect([...RUN_OUTCOME_VALUES]).toEqual([...RUN_OUTCOMES]);
    });

    it('records the run a hold names, and completes it on commit', async () => {
        const { call, human } = await world();
        const run = (await call(human, 'GET', `/runs/${RUN_A}`)).body;

        expect(run).toMatchObject({
            id: RUN_A, ticket: 'DEV-1', board: 'development', dispatcher: 'dispatch-test', holder: 'dispatch-test:11111111', startStatus: 'ready',
            agent: 'builder', model: 'opus', attempt: 1, endStatus: 'in-progress', outcome: 'moved',
            agentMs: 1200, apiMs: 900, turns: 3, sessionId: 's-1', inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40, costUsd: 0.5,
        });
        expect(run.endedAt).not.toBeNull();
        expect(run.models).toHaveLength(2);
        expect(run.models).toContainEqual({ model: 'haiku', input: 2, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: 0.05 });
    });

    it('completes the run on abort with its outcome, and leaves what is unknown null', async () => {
        const { call, human } = await world();

        expect((await call(human, 'GET', `/runs/${RUN_B}`)).body).toMatchObject({
            outcome: 'failed', endStatus: 'ready', agentMs: 5, agent: null, model: null, attempt: null, apiMs: null, turns: null, inputTokens: null, costUsd: null, models: [],
        });
    });

    it('makes the run itself for a hold without details, and an abort without an outcome is aborted', async () => {
        const { call, human, dispatcher } = await world();
        await call(dispatcher, 'POST', '/dispatch/tickets/DEV-3/abort', { reason: 'stop' });
        const open = (await call(human, 'GET', `/runs/${RUN_C}`)).body;
        expect(open).toMatchObject({ outcome: 'aborted' });

        // DEV-2 is back in the queue too, and first
        const popped = (await call(dispatcher, 'POST', '/dispatch/pop', { boards: ['DEV'] })).body.id;
        const held = await call(dispatcher, 'POST', `/dispatch/tickets/${popped}/hold`, { by: 'dispatch-test:44444444' });
        expect(held.status).toBe(200);
        const made = (await call(human, 'GET', '/runs?open=true')).body;
        expect(made).toHaveLength(1);
        expect(made[0]).toMatchObject({ ticket: popped, agent: null, outcome: null, endedAt: null });
        expect(made[0].id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('refuses bodies that are not valid', async () => {
        const { call, dispatcher, hold } = await world();

        expect((await hold('DEV-3', { by: 'x', run: { id: 'not-a-uuid' } })).status).toBe(400);
        expect((await call(dispatcher, 'POST', '/dispatch/tickets/DEV-3/abort', { reason: 'x', outcome: 'exploded' })).status).toBe(400);
        expect((await call(dispatcher, 'POST', '/dispatch/tickets/DEV-3/abort', { reason: 'x', usage: { tokens: { input: 1 } } })).status).toBe(400);
        expect((await call(dispatcher, 'POST', '/dispatch/tickets/DEV-3/commit', { usage: { costUsd: -1 } })).status).toBe(400);
    });

    it('takes the agent token run from the hold, and shows its first 8 characters', async () => {
        const { call, human, dispatcher } = await world();
        const token = (await call(dispatcher, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-3', name: 'builder', minutes: 5 })).body;

        expect(token).toMatchObject({ name: 'builder (DEV-3 33333333)', scope: { ticket: 'DEV-3', agent: 'builder', run: RUN_C } });
        await call(token.token, 'POST', '/tickets/DEV-3/comments', { comment: 'hi' });
        const log = (await call(human, 'GET', '/tickets/DEV-3/log')).body;
        expect(log.at(-1)).toMatchObject({ type: 'comment', role: 'agent', agent: 'builder', run: RUN_C });
    });

    it.each<[string, string, string[]]>([
        ['no filter', '', [RUN_A, RUN_B, RUN_C]],
        ['board', 'board=development', [RUN_A, RUN_B, RUN_C]],
        ['board by prefix', 'board=DEV', [RUN_A, RUN_B, RUN_C]],
        ['ticket', 'ticket=DEV-2', [RUN_B]],
        ['status', 'status=ready', [RUN_A, RUN_B, RUN_C]],
        ['another status', 'status=done', []],
        ['outcome', 'outcome=moved', [RUN_A]],
        ['open', 'open=true', [RUN_C]],
        ['not open', 'open=false', [RUN_A, RUN_B, RUN_C]],
        ['since in the future', 'since=2999-01-01T00:00:00Z', []],
        ['until in the past', 'until=2000-01-01T00:00:00Z', []],
        ['since in the past', 'since=2000-01-01T00:00:00Z', [RUN_A, RUN_B, RUN_C]],
        ['limit', 'limit=2', [RUN_A, RUN_B]],
    ])('filters by %s', async (_name, query, expected) => {
        const { call, human } = await world();
        const reply = await call(human, 'GET', `/runs?${query}`);

        expect(reply.status).toBe(200);
        expect(reply.body.map((run: { id: string }) => run.id).sort()).toEqual([...expected].sort());
    });

    it('pages by the last run of the page before', async () => {
        const { call, human } = await world();
        const first = (await call(human, 'GET', '/runs?limit=2')).body;
        const second = (await call(human, 'GET', `/runs?limit=2&after=${first.at(-1).id}`)).body;

        expect(first).toHaveLength(2);
        expect(second).toHaveLength(1);
        expect([...first, ...second].map((run: { id: string }) => run.id)).toEqual([RUN_A, RUN_B, RUN_C]);
        expect((await call(human, 'GET', '/runs?after=00000000-0000-4000-8000-000000000000')).status).toBe(404);
    });

    it('answers 404 for an unknown run and 400 for a bad filter', async () => {
        const { call, human } = await world();

        expect((await call(human, 'GET', '/runs/00000000-0000-4000-8000-000000000000')).status).toBe(404);
        expect((await call(human, 'GET', '/runs?outcome=exploded')).status).toBe(400);
        expect((await call(human, 'GET', '/runs?board=nothing')).status).toBe(404);
        expect((await call(human, 'GET', '/runs?limit=0')).status).toBe(400);
    });

    it('refuses dispatcher and agent tokens', async () => {
        const { call, dispatcher } = await world();
        const agent = (await call(dispatcher, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-3', name: 'builder', minutes: 5 })).body.token;

        for (const token of [dispatcher, agent]) {
            for (const path of ['/runs', `/runs/${RUN_A}`]) {
                expect(await call(token, 'GET', path)).toMatchObject({ status: 403, body: { code: 7 } });
            }
        }
    });
});
