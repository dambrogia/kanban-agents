import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { spec } from '../src/index.js';
import { startTestServer } from '../src/testing.js';
import { caller, server } from './support.js';

type Role = 'human' | 'dispatcher' | 'agent';
type Call = { path: string; body?: unknown; bytes?: Uint8Array };

const ALL: Role[] = ['human', 'dispatcher', 'agent'];
const OWNER_AND_AGENT: Role[] = ['human', 'agent'];
const DISPATCH: Role[] = ['human', 'dispatcher'];
const OWNER: Role[] = ['human'];
const RUN = '11111111-2222-4333-8444-555555555555';

/**
 * Every route of the API: who may call it, and a call that passes validation, so a refusal can only come from
 * the role. Ticket routes act on DEV-1, which the agent token works on.
 */
const routes: Record<string, { roles: Role[]; call: (context: { otherAgentToken: string; humanTokenId: string }) => Call }> = {
    'GET /whoami': { roles: ALL, call: () => ({ path: '/whoami' }) },
    'GET /limits': { roles: ALL, call: () => ({ path: '/limits' }) },
    'GET /boards': { roles: ALL, call: () => ({ path: '/boards' }) },
    'GET /boards/{board}': { roles: ALL, call: () => ({ path: '/boards/DEV' }) },
    'GET /boards/{board}/statuses': { roles: ALL, call: () => ({ path: '/boards/DEV/statuses' }) },
    'GET /boards/{board}/columns': { roles: ALL, call: () => ({ path: '/boards/DEV/columns' }) },
    'GET /boards/{board}/activity': { roles: ALL, call: () => ({ path: '/boards/DEV/activity' }) },
    'GET /boards/{board}/health': { roles: ALL, call: () => ({ path: '/boards/DEV/health' }) },
    'GET /boards/{board}/blocked': { roles: ALL, call: () => ({ path: '/boards/DEV/blocked' }) },
    'GET /boards/{board}/stale': { roles: ALL, call: () => ({ path: '/boards/DEV/stale' }) },
    'GET /peek': { roles: ALL, call: () => ({ path: '/peek?boards=DEV' }) },
    'GET /search': { roles: ALL, call: () => ({ path: '/search?q=login' }) },
    'GET /tickets/{id}': { roles: ALL, call: () => ({ path: '/tickets/DEV-1' }) },
    'GET /tickets/{id}/content': { roles: ALL, call: () => ({ path: '/tickets/DEV-1/content' }) },
    'GET /tickets/{id}/log': { roles: ALL, call: () => ({ path: '/tickets/DEV-1/log' }) },
    'GET /tickets/{id}/attachments': { roles: ALL, call: () => ({ path: '/tickets/DEV-1/attachments' }) },
    'GET /tickets/{id}/attachments/{name}': { roles: ALL, call: () => ({ path: '/tickets/DEV-1/attachments/spec.md' }) },
    'POST /tickets': { roles: ALL, call: () => ({ path: '/tickets', body: { board: 'DEV', title: 'New', priority: 3 } }) },
    'POST /tickets/{id}/comments': { roles: ALL, call: () => ({ path: '/tickets/DEV-1/comments', body: { comment: 'hi' } }) },
    'PATCH /tickets/{id}': { roles: OWNER_AND_AGENT, call: () => ({ path: '/tickets/DEV-1', body: { title: 'Renamed' } }) },
    'PUT /tickets/{id}/tags/{name}': { roles: OWNER_AND_AGENT, call: () => ({ path: '/tickets/DEV-1/tags/size', body: { value: 'light', overwrite: true } }) },
    'DELETE /tickets/{id}/tags/{name}': { roles: OWNER_AND_AGENT, call: () => ({ path: '/tickets/DEV-1/tags/area' }) },
    'PUT /tickets/{id}/attachments/{name}': { roles: OWNER_AND_AGENT, call: () => ({ path: '/tickets/DEV-1/attachments/notes.md', bytes: new TextEncoder().encode('notes') }) },
    'DELETE /tickets/{id}/attachments/{name}': { roles: OWNER_AND_AGENT, call: () => ({ path: '/tickets/DEV-1/attachments/spec.md' }) },
    'POST /tickets/{id}/move': { roles: OWNER_AND_AGENT, call: () => ({ path: '/tickets/DEV-1/move', body: { to: 'in-progress' } }) },
    'POST /tickets/{id}/block': { roles: OWNER_AND_AGENT, call: () => ({ path: '/tickets/DEV-1/block', body: { ticket: 'DEV-2' } }) },
    'POST /tickets/{id}/unblock': { roles: OWNER_AND_AGENT, call: () => ({ path: '/tickets/DEV-1/unblock', body: { ticket: 'DEV-2' } }) },
    'POST /dispatch/pop': { roles: DISPATCH, call: () => ({ path: '/dispatch/pop', body: { boards: ['DEV'] } }) },
    'POST /dispatch/tickets/{id}/hold': { roles: DISPATCH, call: () => ({ path: '/dispatch/tickets/DEV-1/hold', body: { by: 'run-2' } }) },
    'POST /dispatch/tickets/{id}/heartbeat': { roles: DISPATCH, call: () => ({ path: '/dispatch/tickets/DEV-1/heartbeat', body: {} }) },
    'POST /dispatch/tickets/{id}/commit': { roles: DISPATCH, call: () => ({ path: '/dispatch/tickets/DEV-1/commit', body: {} }) },
    'POST /dispatch/tickets/{id}/abort': { roles: DISPATCH, call: () => ({ path: '/dispatch/tickets/DEV-1/abort', body: { reason: 'stopped' } }) },
    'POST /dispatch/tickets/{id}/release': { roles: DISPATCH, call: () => ({ path: '/dispatch/tickets/DEV-1/release', body: {} }) },
    'POST /dispatch/tickets/{id}/delay': { roles: DISPATCH, call: () => ({ path: '/dispatch/tickets/DEV-1/delay', body: { minutes: 5 } }) },
    'POST /dispatch/tickets/{id}/assign': { roles: DISPATCH, call: () => ({ path: '/dispatch/tickets/DEV-1/assign', body: { assignees: ['builder'] } }) },
    'POST /dispatch/tickets/{id}/block': { roles: DISPATCH, call: () => ({ path: '/dispatch/tickets/DEV-1/block', body: { reason: 'Owner: a key' } }) },
    'POST /dispatch/agent-tokens': { roles: DISPATCH, call: () => ({ path: '/dispatch/agent-tokens', body: { ticket: 'DEV-1', name: 'builder', minutes: 5 } }) },
    'POST /dispatch/events': { roles: DISPATCH, call: () => ({ path: '/dispatch/events', body: { level: 'info', message: 'hello' } }) },
    'DELETE /dispatch/agent-tokens/{tokenId}': { roles: DISPATCH, call: ({ otherAgentToken }) => ({ path: `/dispatch/agent-tokens/${otherAgentToken}` }) },
    'GET /runs': { roles: OWNER, call: () => ({ path: '/runs' }) },
    'GET /runs/{id}': { roles: OWNER, call: () => ({ path: `/runs/${RUN}` }) },
    'GET /admin/config': { roles: OWNER, call: () => ({ path: '/admin/config' }) },
    'POST /admin/config': { roles: OWNER, call: () => ({ path: '/admin/config', body: 'config' }) },
    'GET /admin/outbox': { roles: OWNER, call: () => ({ path: '/admin/outbox' }) },
    'GET /admin/tokens': { roles: OWNER, call: () => ({ path: '/admin/tokens' }) },
    'POST /admin/tokens': { roles: OWNER, call: () => ({ path: '/admin/tokens', body: { name: 'dispatch-ops', role: 'dispatcher' } }) },
    'DELETE /admin/tokens/{tokenId}': { roles: OWNER, call: ({ humanTokenId }) => ({ path: `/admin/tokens/${humanTokenId}` }) },
    'POST /admin/archive': { roles: OWNER, call: () => ({ path: '/admin/archive', body: { days: 30 } }) },
    'GET /admin/export': { roles: OWNER, call: () => ({ path: '/admin/export' }) },
    // the server has tickets, so the owner's import is refused as a conflict, after the role check
    'POST /admin/import': { roles: OWNER, call: () => ({ path: '/admin/import', bytes: new Uint8Array(1024) }) },
};

/** DEV-1 popped and held by the dispatcher with an agent token, DEV-2 waiting, and a spare token of each kind to revoke. */
async function world(change?: (config: any) => void) {
    const { server: started, config, call } = await server(change);
    const { human, dispatcher } = started;

    expect((await call(human, 'POST', '/tickets', { board: 'DEV', title: 'Fix login', priority: 1, status: 'ready', tags: { area: 'ui' }, content: '# Login' })).status).toBe(201);
    expect((await call(human, 'POST', '/tickets', { board: 'DEV', title: 'API', priority: 2, status: 'ready' })).status).toBe(201);
    await call(human, 'PUT', '/tickets/DEV-1/attachments/spec.md', undefined, { bytes: new TextEncoder().encode('# Spec') });
    expect((await call(dispatcher, 'POST', '/dispatch/pop', { boards: ['DEV'] })).body.id).toBe('DEV-1');
    await call(dispatcher, 'POST', '/dispatch/tickets/DEV-1/hold', { by: 'run-1', run: { id: RUN } });

    const agent = (await call(dispatcher, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-1', name: 'builder', minutes: 30 })).body;
    const other = (await call(dispatcher, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-1', name: 'reviewer', minutes: 30 })).body;
    const spare = (await call(human, 'POST', '/admin/tokens', { name: 'spare', role: 'human' })).body;

    return { started, config, call, tokens: { human, dispatcher, agent: agent.token as string }, otherAgentToken: other.id as string, humanTokenId: spare.id as string };
}

afterEach(() => { vi.useRealTimers(); });

describe('routes by role', () => {
    const documented = Object.entries((spec() as { paths: Record<string, Record<string, unknown>> }).paths)
        .flatMap(([path, methods]) => Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`));
    const open = ['GET /health', 'GET /openapi.json'];

    it('has a role rule for every route in the spec, and no rule for a route that is gone', () => {
        expect(documented.filter((route) => ! open.includes(route)).sort()).toEqual(Object.keys(routes).sort());
    });

    it.each(Object.entries(routes))('%s', async (route, { roles, call: request }) => {
        const { config, call, tokens, otherAgentToken, humanTokenId } = await world();
        const method = route.split(' ')[0]!;
        const { path, body, bytes } = request({ otherAgentToken, humanTokenId });

        // the agent first: the dispatcher's commit or abort would revoke its token
        for (const role of ['agent', 'dispatcher', 'human'] as Role[]) {
            const reply = await call(tokens[role], method, path, body === 'config' ? config : body, bytes === undefined ? {} : { bytes });

            if (roles.includes(role)) {
                expect([401, 403], `${role} ${route}: ${JSON.stringify(reply.body)}`).not.toContain(reply.status);
                expect(reply.status, `${role} ${route}: ${JSON.stringify(reply.body)}`).toBeLessThan(500);
            } else {
                expect(reply, `${role} ${route}`).toMatchObject({ status: 403, body: { error: 'ForbiddenError', code: 7 } });
            }
        }
    });

    it('lets anyone reach the health check and the spec without a token', async () => {
        const { call } = await server();

        expect((await call(undefined, 'GET', '/health')).status).toBe(200);
        expect((await call(undefined, 'GET', '/openapi.json')).body.paths['/boards']).toBeDefined();
    });
});

describe('an agent', () => {
    it('changes its own ticket and the tickets it created, but no others', async () => {
        const { call, tokens } = await world();
        const created = await call(tokens.agent, 'POST', '/tickets', { board: 'DEV', title: 'Follow-up', priority: 3 });

        expect(created.body.createdBy).toBe('builder (DEV-1 11111111)');
        expect((await call(tokens.agent, 'PATCH', '/tickets/DEV-1', { title: 'Own' })).status).toBe(200);
        expect((await call(tokens.agent, 'PATCH', `/tickets/${created.body.id}`, { title: 'Created' })).status).toBe(200);
        expect(await call(tokens.agent, 'PATCH', '/tickets/DEV-2', { title: 'Other' })).toMatchObject({ status: 403, body: { code: 7 } });
        expect((await call(tokens.agent, 'PUT', '/tickets/DEV-2/tags/a', { value: 'b' })).status).toBe(403);
        expect((await call(tokens.agent, 'POST', '/tickets/DEV-2/move', { to: 'in-progress' })).status).toBe(403);
    });

    it('comments on any ticket, as itself', async () => {
        const { call, tokens } = await world();

        expect((await call(tokens.agent, 'POST', '/tickets/DEV-2/comments', { comment: 'Seen this' })).status).toBe(200);
        expect((await call(tokens.human, 'GET', '/tickets/DEV-2/log')).body.at(-1)).toMatchObject({ type: 'comment', author: 'builder (DEV-1 11111111)' });
    });

    it('lifts ticket blockers, but not the ones that wait on the owner', async () => {
        const { call, tokens } = await world();
        await call(tokens.agent, 'POST', '/tickets/DEV-1/block', { ticket: 'DEV-2' });
        await call(tokens.agent, 'POST', '/tickets/DEV-1/block', { reason: 'Owner: a key' });

        expect((await call(tokens.agent, 'POST', '/tickets/DEV-1/unblock', { ticket: 'DEV-2' })).status).toBe(200);
        expect(await call(tokens.agent, 'POST', '/tickets/DEV-1/unblock', {})).toMatchObject({ status: 403, body: { error: 'ForbiddenError', code: 7 } });
        expect((await call(tokens.human, 'POST', '/tickets/DEV-1/unblock', {})).status).toBe(200);
    });

    it('does not move a ticket out of a status where people decide, while the owner does', async () => {
        const { call, tokens } = await world((config) => {
            config.boards.development.columns.todo.statuses.backlog.hitl = 'by-design';
        });
        const created = (await call(tokens.agent, 'POST', '/tickets', { board: 'DEV', title: 'Needs the owner', priority: 3, status: 'backlog' })).body;

        expect(await call(tokens.agent, 'POST', `/tickets/${created.id}/move`, { to: 'ready' })).toMatchObject({ status: 403, body: { code: 7 } });
        expect((await call(tokens.human, 'POST', `/tickets/${created.id}/move`, { to: 'ready' })).body.status).toBe('ready');
    });

    it('moves its held ticket only as pending, until the dispatcher commits', async () => {
        const { call, tokens } = await world();
        const moved = await call(tokens.agent, 'POST', '/tickets/DEV-1/move', { to: 'in-progress', comment: 'starting' });

        expect(moved.body).toMatchObject({ status: 'ready', pendingMove: { to: 'in-progress' } });
        const committed = await call(tokens.dispatcher, 'POST', '/dispatch/tickets/DEV-1/commit', {});
        expect(committed.body).toMatchObject({ status: 'in-progress', pendingMove: null, hold: null });
        expect((await call(tokens.human, 'GET', '/tickets/DEV-1/log')).body.filter((entry: any) => entry.type === 'move'))
            .toEqual([expect.objectContaining({ author: 'builder (DEV-1 11111111)', comment: 'starting' })]);
    });
});

describe('a dispatcher', () => {
    it('creates tickets and comments, but changes them only through /dispatch', async () => {
        const { call, tokens } = await world();

        expect((await call(tokens.dispatcher, 'POST', '/tickets', { board: 'DEV', title: 'Conflict', priority: 1 })).body.createdBy).toBe('dispatch-test');
        expect((await call(tokens.dispatcher, 'POST', '/tickets/DEV-2/comments', { comment: 'note' })).status).toBe(200);
        expect((await call(tokens.dispatcher, 'PATCH', '/tickets/DEV-2', { title: 'x' })).status).toBe(403);
        expect((await call(tokens.dispatcher, 'POST', '/tickets/DEV-2/move', { to: 'in-progress' })).status).toBe(403);
        expect((await call(tokens.dispatcher, 'PUT', '/tickets/DEV-2/tags/a', { value: 'b' })).status).toBe(403);
        expect((await call(tokens.dispatcher, 'POST', '/dispatch/tickets/DEV-2/assign', { assignees: ['builder'] })).body.assignees).toEqual(['builder']);
    });
});

describe('agent tokens', () => {
    it('are only for a held ticket, and named after the agent, the ticket and the run', async () => {
        const { call, tokens } = await world();

        expect(await call(tokens.dispatcher, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-2', name: 'builder', minutes: 5 }))
            .toMatchObject({ status: 409, body: { error: 'ConflictError', code: 5 } });
        expect((await call(tokens.agent, 'GET', '/whoami')).body).toEqual({ name: 'builder (DEV-1 11111111)', role: 'agent', scope: { ticket: 'DEV-1', agent: 'builder', run: expect.any(String), holdAt: expect.any(String) }, boards: null });
    });

    it.each(['commit', 'abort'])('are revoked by %s', async (end) => {
        const { call, tokens } = await world();

        await call(tokens.dispatcher, 'POST', `/dispatch/tickets/DEV-1/${end}`, end === 'abort' ? { reason: 'stopped' } : {});
        expect(await call(tokens.agent, 'GET', '/whoami')).toMatchObject({ status: 401, body: { error: 'UnauthorizedError', code: 7 } });
    });

    it('expire after their minutes', async () => {
        const { call, tokens } = await world();
        const short = (await call(tokens.dispatcher, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-1', name: 'builder', minutes: 1 })).body;

        expect((await call(short.token, 'GET', '/whoami')).status).toBe(200);
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
        expect(await call(short.token, 'GET', '/whoami')).toMatchObject({ status: 401, body: { message: expect.stringContaining('expired') } });
    });

    it('can be revoked one by one', async () => {
        const { call, tokens, otherAgentToken } = await world();

        expect((await call(tokens.dispatcher, 'DELETE', `/dispatch/agent-tokens/${otherAgentToken}`)).body).toEqual({ revoked: true });
        // only agent tokens go this way
        const humans = (await call(tokens.human, 'GET', '/admin/tokens')).body.filter((token: any) => token.role === 'human');
        expect((await call(tokens.dispatcher, 'DELETE', `/dispatch/agent-tokens/${humans[0].id}`)).status).toBe(404);
    });
});

describe('tokens', () => {
    it('are refused when unknown, revoked or missing', async () => {
        const { call, tokens, humanTokenId } = await world();
        const spare = (await call(tokens.human, 'POST', '/admin/tokens', { name: 'other', role: 'human' })).body;
        await call(tokens.human, 'DELETE', `/admin/tokens/${spare.id}`);

        for (const token of ['kanban_nope', spare.token, undefined]) {
            expect(await call(token, 'GET', '/boards')).toMatchObject({ status: 401, body: { error: 'UnauthorizedError', code: 7 } });
        }

        expect(humanTokenId).toBeDefined();
    });
});

describe('an agent on a ticket that is not its own', () => {
    const changes = Object.entries(routes).filter(([, { roles }]) => roles === OWNER_AND_AGENT);

    // the same calls as above, on DEV-2: not the agent's ticket, and not one it created
    it.each(changes)('%s is refused', async (route, { call: request }) => {
        const { call, tokens, otherAgentToken, humanTokenId } = await world();
        const method = route.split(' ')[0]!;
        const { path, body, bytes } = request({ otherAgentToken, humanTokenId });
        const other = (value: unknown) => value === undefined
            ? undefined
            : JSON.parse(JSON.stringify(value).replaceAll('DEV-2', 'DEV-X').replaceAll('DEV-1', 'DEV-2').replaceAll('DEV-X', 'DEV-1'));
        const reply = await call(tokens.agent, method, path.replace('DEV-1', 'DEV-2'), other(body), bytes === undefined ? {} : { bytes });

        expect(reply, route).toMatchObject({ status: 403, body: { error: 'ForbiddenError', code: 7 } });
    });
});

describe('an agent run', () => {
    it('can no longer write once its hold is over, even before its token is revoked', async () => {
        const { started, call, tokens } = await world();
        expect((await call(tokens.agent, 'PATCH', '/tickets/DEV-1', { title: 'Mine' })).status).toBe(200);

        // the hold ends without the server's commit, so the token stays valid
        const { SqliteStorage } = await import('@kanban-agents/store');
        const storage = new SqliteStorage(`${started.dir}/kanban.db`);
        await storage.transaction(async (tx) => {
            const ticket = (await tx.ticket('DEV-1'))!;
            await tx.update({ ...ticket, hold: null, version: ticket.version + 1 }, ticket.version, []);
        });
        await storage.close();

        expect((await call(tokens.agent, 'GET', '/whoami')).status).toBe(200);
        expect(await call(tokens.agent, 'PATCH', '/tickets/DEV-1', { title: 'Late' })).toMatchObject({ status: 403, body: { message: expect.stringContaining('is over') } });
        // a new hold is a new run, which needs a new token
        await call(tokens.dispatcher, 'POST', '/dispatch/tickets/DEV-1/hold', { by: 'run-2' });
        expect((await call(tokens.agent, 'PATCH', '/tickets/DEV-1', { title: 'Late' })).status).toBe(403);
    });

    it('keeps its token when the commit fails, and the ticket stays held', async () => {
        const { call, tokens } = await world();
        await call(tokens.agent, 'POST', '/tickets/DEV-1/move', { to: 'in-progress' });
        await call(tokens.human, 'POST', '/tickets/DEV-1/block', { ticket: 'DEV-2' });

        expect(await call(tokens.dispatcher, 'POST', '/dispatch/tickets/DEV-1/commit', {})).toMatchObject({ status: 422, body: { code: 2 } });
        expect((await call(tokens.agent, 'GET', '/whoami')).status).toBe(200);
        expect((await call(tokens.human, 'GET', '/tickets/DEV-1')).body.hold).toMatchObject({ by: 'run-1' });
        // abort then ends it, token and all
        expect((await call(tokens.dispatcher, 'POST', '/dispatch/tickets/DEV-1/abort', { reason: 'blocked' })).status).toBe(200);
        expect((await call(tokens.agent, 'GET', '/whoami')).status).toBe(401);
    });

    it('can not change a ticket it created while another run holds it', async () => {
        const { call, tokens } = await world();
        const created = (await call(tokens.agent, 'POST', '/tickets', { board: 'DEV', title: 'Follow-up', priority: 1, status: 'ready' })).body;
        expect((await call(tokens.agent, 'PATCH', `/tickets/${created.id}`, { title: 'Mine' })).status).toBe(200);

        expect((await call(tokens.dispatcher, 'POST', '/dispatch/pop', { boards: ['DEV'] })).body.id).toBe(created.id);
        await call(tokens.dispatcher, 'POST', `/dispatch/tickets/${created.id}/hold`, { by: 'run-3' });

        expect((await call(tokens.agent, 'PATCH', `/tickets/${created.id}`, { title: 'Again' })).status).toBe(403);
        expect((await call(tokens.agent, 'POST', `/tickets/${created.id}/move`, { to: 'cancelled' })).status).toBe(403);
    });

    it('goes by the token, not its name: a new token with the same name owns nothing', async () => {
        const { call, tokens } = await world();
        const created = (await call(tokens.agent, 'POST', '/tickets', { board: 'DEV', title: 'Follow-up', priority: 3 })).body;
        await call(tokens.dispatcher, 'POST', '/dispatch/tickets/DEV-1/commit', {});
        await call(tokens.dispatcher, 'POST', '/dispatch/tickets/DEV-1/hold', { by: 'run-1', run: { id: '11111111-aaaa-4333-8444-555555555555' } });

        const again = (await call(tokens.dispatcher, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-1', name: 'builder', minutes: 30 })).body;
        expect(again.name).toBe('builder (DEV-1 11111111)');
        expect((await call(again.token, 'PATCH', `/tickets/${created.id}`, { title: 'Not mine' })).status).toBe(403);
        expect((await call(again.token, 'PATCH', '/tickets/DEV-1', { title: 'Mine' })).status).toBe(200);
    });

    it.each([
        ['a name with a parenthesis', { name: 'builder)' }],
        ['more than a day', { name: 'builder', minutes: 1441 }],
    ])('gets no token for %s', async (_, fields) => {
        const { call, tokens } = await world();

        expect(await call(tokens.dispatcher, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-1', minutes: 30, ...fields }))
            .toMatchObject({ status: 400, body: { code: 1 } });
    });
});

describe('another dispatcher', () => {
    it("can't end, extend or take tokens for a run it doesn't hold, while the owner can", async () => {
        const { call, tokens, otherAgentToken } = await world();
        const other = (await call(tokens.human, 'POST', '/admin/tokens', { name: 'dispatch-ops', role: 'dispatcher' })).body.token as string;

        for (const [path, body] of [
            ['/dispatch/tickets/DEV-1/commit', {}],
            ['/dispatch/tickets/DEV-1/abort', { reason: 'mine now' }],
            ['/dispatch/tickets/DEV-1/heartbeat', {}],
            ['/dispatch/agent-tokens', { ticket: 'DEV-1', name: 'builder', minutes: 5 }],
        ] as const) {
            expect(await call(other, 'POST', path, body), path).toMatchObject({ status: 403, body: { code: 7 } });
        }

        expect(await call(other, 'DELETE', `/dispatch/agent-tokens/${otherAgentToken}`)).toMatchObject({ status: 403, body: { code: 7 } });
        expect((await call(tokens.human, 'POST', '/dispatch/tickets/DEV-1/heartbeat', {})).status).toBe(200);
        expect((await call(tokens.human, 'POST', '/dispatch/tickets/DEV-1/commit', {})).status).toBe(200);
    });
});

describe('a dispatcher limited to boards', () => {
    /** DEV as in world, and an OPS board with OPS-1 ready, for a dispatcher limited to DEV. */
    async function scoped() {
        const context = await world((config) => {
            config.boards.operations = { ...structuredClone(config.boards.development), prefix: 'OPS', label: 'Operations' };
        });
        const { call, tokens } = context;
        expect((await call(tokens.human, 'POST', '/tickets', { board: 'operations', title: 'Restart', priority: 1, status: 'ready' })).status).toBe(201);
        const created = await call(tokens.human, 'POST', '/admin/tokens', { name: 'dispatch-dev', role: 'dispatcher', boards: ['DEV'] });

        return { ...context, created, devOnly: created.body.token as string };
    }

    it('is created with the boards by ID, found by ID or prefix, and shows them', async () => {
        const { call, tokens, created, devOnly } = await scoped();

        expect(created).toMatchObject({ status: 201, body: { role: 'dispatcher', boards: ['development'] } });
        expect((await call(devOnly, 'GET', '/whoami')).body).toEqual({ name: 'dispatch-dev', role: 'dispatcher', scope: null, boards: ['development'] });
        expect((await call(tokens.human, 'GET', '/admin/tokens')).body.find((found: { name: string }) => found.name === 'dispatch-dev').boards).toEqual(['development']);
        // a token without boards works on every board, as before
        expect((await call(tokens.dispatcher, 'GET', '/whoami')).body.boards).toBeNull();
    });

    it('refuses boards that are not in the config, and boards for the owner', async () => {
        const { call, tokens } = await scoped();

        expect(await call(tokens.human, 'POST', '/admin/tokens', { name: 'dispatch-x', role: 'dispatcher', boards: ['NOPE'] }))
            .toMatchObject({ status: 400, body: { message: expect.stringMatching(/Board NOPE is not in the config. There are: development, operations/) } });
        expect((await call(tokens.human, 'POST', '/admin/tokens', { name: 'owner-x', role: 'human', boards: ['DEV'] })).status).toBe(400);
        expect((await call(tokens.human, 'POST', '/admin/tokens', { name: 'dispatch-x', role: 'dispatcher', boards: [] })).status).toBe(400);
    });

    it('pops, holds and runs tickets on its boards only, and still reads every board', async () => {
        const { call, devOnly } = await scoped();

        expect(await call(devOnly, 'POST', '/dispatch/pop', { boards: ['OPS'] }))
            .toMatchObject({ status: 403, body: { code: 7, message: expect.stringMatching(/dispatch-dev works on development, so it can't pop tickets on operations/) } });
        // a queue that names another board is refused whole, rather than quietly skipping it
        expect((await call(devOnly, 'POST', '/dispatch/pop', { boards: ['DEV', 'OPS'] })).status).toBe(403);
        expect((await call(devOnly, 'POST', '/dispatch/pop', { boards: ['DEV'] })).body.id).toBe('DEV-2');

        for (const [path, body] of [
            ['/dispatch/tickets/OPS-1/hold', { by: 'run-9' }],
            ['/dispatch/tickets/OPS-1/delay', { minutes: 5 }],
            ['/dispatch/tickets/OPS-1/assign', { assignees: ['builder'] }],
            ['/dispatch/tickets/OPS-1/release', {}],
            ['/dispatch/tickets/OPS-1/block', { reason: 'Owner: a key' }],
            ['/dispatch/agent-tokens', { ticket: 'OPS-1', name: 'builder', minutes: 5 }],
            ['/dispatch/events', { level: 'info', message: 'about OPS', ticket: 'OPS-1' }],
            ['/tickets', { board: 'operations', title: 'Conflict', priority: 1 }],
            ['/tickets/OPS-1/comments', { comment: 'note' }],
        ] as const) {
            expect(await call(devOnly, 'POST', path, body), path).toMatchObject({ status: 403, body: { code: 7 } });
        }

        expect((await call(devOnly, 'POST', '/tickets', { board: 'DEV', title: 'Conflict', priority: 1 })).status).toBe(201);
        expect((await call(devOnly, 'POST', '/tickets/DEV-2/comments', { comment: 'note' })).status).toBe(200);
        expect((await call(devOnly, 'POST', '/dispatch/events', { level: 'info', message: 'not about a ticket' })).status).toBe(200);
        expect((await call(devOnly, 'GET', '/tickets/OPS-1')).status).toBe(200);
        expect((await call(devOnly, 'GET', '/peek?boards=OPS')).status).toBe(200);
    });

    it('gets agent tokens only for tickets on its boards, even one held without a token', async () => {
        const { call, tokens, devOnly } = await scoped();
        // the owner holds OPS-1, so the hold names no dispatcher's token
        await call(tokens.human, 'POST', '/dispatch/pop', { boards: ['OPS'] });
        expect((await call(tokens.human, 'POST', '/dispatch/tickets/OPS-1/hold', { by: 'owner-run' })).status).toBe(200);

        expect(await call(devOnly, 'POST', '/dispatch/agent-tokens', { ticket: 'OPS-1', name: 'builder', minutes: 5 }))
            .toMatchObject({ status: 403, body: { code: 7 } });
    });

    it('limits its agents to its boards too', async () => {
        const { call, devOnly } = await scoped();
        expect((await call(devOnly, 'POST', '/dispatch/pop', { boards: ['DEV'] })).body.id).toBe('DEV-2');
        expect((await call(devOnly, 'POST', '/dispatch/tickets/DEV-2/hold', { by: 'run-9' })).status).toBe(200);
        const agent = await call(devOnly, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-2', name: 'builder', minutes: 5 });

        expect(agent).toMatchObject({ status: 201, body: { role: 'agent', boards: ['development'] } });
        const token = agent.body.token as string;
        expect((await call(token, 'GET', '/whoami')).body.boards).toEqual(['development']);

        // not on another board: creating, commenting, or anything else
        expect(await call(token, 'POST', '/tickets', { board: 'operations', title: 'Elsewhere', priority: 1 }))
            .toMatchObject({ status: 403, body: { code: 7, message: expect.stringMatching(/works on development, so it can't create tickets on operations/) } });
        expect(await call(token, 'POST', '/tickets/OPS-1/comments', { comment: 'note' })).toMatchObject({ status: 403, body: { code: 7 } });
        expect((await call(token, 'GET', '/tickets/OPS-1')).status).toBe(200);

        // on its own board, as before: its run's ticket, and the tickets it creates
        expect((await call(token, 'POST', '/tickets/DEV-2/comments', { comment: 'working' })).status).toBe(200);
        const created = await call(token, 'POST', '/tickets', { board: 'DEV', title: 'Follow-up', priority: 2 });
        expect(created.status).toBe(201);
        expect((await call(token, 'PATCH', `/tickets/${created.body.id}`, { title: 'Follow-up, renamed' })).status).toBe(200);
    });

    it('leaves the agents of a dispatcher without boards on every board', async () => {
        const { call, tokens } = await scoped();

        expect((await call(tokens.agent, 'GET', '/whoami')).body.boards).toBeNull();
        expect((await call(tokens.agent, 'POST', '/tickets', { board: 'operations', title: 'Elsewhere', priority: 1 })).status).toBe(201);
    });
});

describe('boards on a token before a config is applied', () => {
    it('are refused, as a prefix could never be told from a board\'s ID', async () => {
        const started = await startTestServer();
        onTestFinished(() => started.close());
        const call = caller(started);

        expect(await call(started.human, 'POST', '/admin/tokens', { name: 'dispatch-dev', role: 'dispatcher', boards: ['DEV'] }))
            .toMatchObject({ status: 400, body: { code: 1, message: expect.stringMatching(/No board config is applied yet.*kanban config apply first/) } });
        // without boards, as before
        expect((await call(started.human, 'POST', '/admin/tokens', { name: 'dispatch-dev', role: 'dispatcher' })).status).toBe(201);
    });
});
