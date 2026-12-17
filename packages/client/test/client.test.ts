import * as fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { startTestServer, type TestServer } from '@kanban-agents/server/testing';
import { ApiError, clientSettings, KanbanClient } from '../src/index.js';

const exampleConfig = () => JSON.parse(fs.readFileSync(new URL('../../core/example.config.json', import.meta.url), 'utf8'));

let server: TestServer;
let human: KanbanClient;
let dispatcher: KanbanClient;

beforeAll(async () => {
    server = await startTestServer(exampleConfig());
    human = new KanbanClient({ url: server.url, token: server.human });
    dispatcher = new KanbanClient({ url: server.url, token: server.dispatcher });
});

afterAll(() => server.close());

const shown = (error: unknown) => error instanceof ApiError ? { status: error.status, code: error.code, error: error.error } : error;

describe('the client', () => {
    it('reads boards and their state', async () => {
        await human.createTicket({ board: 'DEV', title: 'Fix login', priority: 1, status: 'ready', tags: { area: 'ui' } });

        expect(await human.whoami()).toEqual({ name: 'human', role: 'human', scope: null, boards: null });
        expect((await human.boards()).map((board) => board.prefix)).toEqual(['DEV']);
        expect(await human.board('DEV')).toMatchObject({ id: 'development', wipLimit: 3 });
        expect((await human.statuses('DEV', 'todo')).map((status) => status.id)).toEqual(['backlog', 'ready']);
        expect((await human.columns('DEV', { area: 'ui' })).find((column) => column.id === 'todo')?.total).toBe(1);
        expect((await human.columns('DEV', { area: 'api' })).find((column) => column.id === 'todo')?.total).toBe(0);
        expect(await human.activity('DEV', { last: 5 })).toEqual([]);
        expect(await human.health('DEV', { minutes: 30 })).toMatchObject({ healthy: true, queue: 1 });
        expect(await human.blocked('DEV')).toEqual([]);
        expect(await human.stale('DEV')).toEqual([]);
        expect((await human.peek(['DEV'], { statuses: ['ready'], count: 5 })).map((ticket) => ticket.id)).toEqual(['DEV-1']);
        expect(await human.search('login', { boards: ['DEV'], archived: false, limit: 5 })).toMatchObject({ total: 1, hits: [{ id: 'DEV-1', snippet: expect.stringContaining('[login]') }] });
    });

    it('changes tickets, their tags, markdown and attachments', async () => {
        const created = await human.createTicket({ board: 'DEV', title: 'Spec', priority: 2, content: '# Spec\n' });
        const id = created.id;

        expect(created).toMatchObject({ status: 'backlog', createdBy: 'human', column: 'todo', archived: false });
        expect(await human.content(id)).toBe('# Spec\n');
        expect((await human.update(id, { title: 'Spec v2', content: '# v2\n' })).title).toBe('Spec v2');
        expect((await human.addTag(id, 'size', 'light')).tags).toEqual({ size: 'light' });
        expect((await human.addTag(id, 'size', 'heavy', true)).tags).toEqual({ size: 'heavy' });
        expect((await human.removeTag(id, 'size')).tags).toEqual({});
        expect((await human.comment(id, 'looked at it')).id).toBe(id);

        const bytes = new Uint8Array([0, 1, 254, 255]);
        expect(await human.attach(id, 'shots/1.png', bytes)).toMatchObject({ attachment: { name: 'shots/1.png', bytes: 4, isText: false }, version: expect.any(Number) });
        expect(await human.attachment(id, 'shots/1.png')).toEqual(bytes);
        expect((await human.attachments(id)).map((info) => info.name)).toEqual(['shots/1.png']);
        expect(await human.detach(id, 'shots/1.png')).toEqual({ attachments: [], version: expect.any(Number) });

        const details = await human.ticket(id);
        expect(details).toMatchObject({ id, visits: 1, attachments: [], edges: expect.any(Object), full: [] });
        expect((await human.log(id)).map((entry) => entry.type)).toEqual(['create', 'comment', 'attach', 'detach']);

        expect((await human.move(id, { to: 'ready', comment: 'specced' })).status).toBe('ready');
        expect((await human.block(id, { reason: 'Owner: a key' })).blocked).toBe(true);
        expect((await human.unblock(id)).blocked).toBe(false);
    });

    it('runs the dispatcher routes, and gives agent tokens', async () => {
        const created = await human.createTicket({ board: 'DEV', title: 'Queue me', priority: 1, status: 'ready' });
        const popped = await dispatcher.dispatch.pop({ boards: ['DEV'], maxTaken: 5 });
        const id = popped!.id;

        expect(popped?.takenAt).not.toBeNull();
        expect((await dispatcher.dispatch.hold(id, 'run-1')).hold).toMatchObject({ by: 'run-1' });
        const token = await dispatcher.dispatch.agentToken({ ticket: id, name: 'builder', minutes: 10 });
        const agent = new KanbanClient({ url: server.url, token: token.token });
        expect(await agent.whoami()).toMatchObject({ role: 'agent', scope: { ticket: id, agent: 'builder', run: expect.any(String) } });
        expect((await agent.move(id, { to: 'in-progress' })).pendingMove).toMatchObject({ to: 'in-progress' });
        expect((await dispatcher.dispatch.heartbeat(id)).id).toBe(id);
        expect((await dispatcher.dispatch.commit(id)).status).toBe('in-progress');

        const spare = await dispatcher.dispatch.agentToken({ ticket: id, name: 'reviewer', minutes: 10 }).catch(shown);
        expect(spare).toMatchObject({ status: 409, code: 5 });

        expect((await dispatcher.dispatch.assign(id, ['reviewer'])).assignees).toEqual(['reviewer']);
        expect((await dispatcher.dispatch.delay(id, 5)).waitUntil).not.toBeNull();
        expect((await dispatcher.dispatch.block(id, { reason: 'Owner: approve' })).blocked).toBe(true);
        expect(created.id).toBeDefined();

        // other tests' tickets may be in the queue too, so follow whichever is next
        const next = (await dispatcher.dispatch.pop({ boards: ['DEV'], statuses: ['ready'] }))!.id;
        await dispatcher.dispatch.hold(next, 'run-2');
        const again = await dispatcher.dispatch.agentToken({ ticket: next, name: 'builder', minutes: 10 });
        expect(await dispatcher.dispatch.revokeAgentToken(again.id)).toEqual({ revoked: true });
        expect(await dispatcher.dispatch.abort(next, 'stopped')).toMatchObject({ hold: null, takenAt: null });

        const last = (await dispatcher.dispatch.pop({ boards: ['DEV'], statuses: ['ready'] }))!.id;
        expect((await dispatcher.dispatch.release(last)).takenAt).toBeNull();
    });

    it('sends the run a hold names, its usage and its outcome, and reads runs back', async () => {
        const id = (await human.createTicket({ board: 'DEV', title: 'Record me', priority: 1, status: 'ready' })).id;
        const run = '4a4a4a4a-2222-4333-8444-555555555555';
        const usage = { agentMs: 10, tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, costUsd: 0.1, models: [{ model: 'opus', input: 1, output: 2, cacheRead: 3, cacheWrite: 4, costUsd: 0.1 }] };

        while ((await dispatcher.dispatch.pop({ boards: ['DEV'], statuses: ['ready'] }))!.id !== id) {
            // other tests' tickets may be in the queue first: leave them taken
        }

        expect((await dispatcher.dispatch.hold(id, 'run-4a', { id: run, agent: 'builder', model: 'opus', attempt: 2 })).hold).toMatchObject({ run });
        expect((await human.runs.list({ open: true, ticket: id })).map((found) => found.id)).toEqual([run]);
        await dispatcher.dispatch.abort(id, 'merge failed', { outcome: 'failed', usage });

        expect(await human.runs.get(run)).toMatchObject({
            id: run, agent: 'builder', model: 'opus', attempt: 2, outcome: 'failed', agentMs: 10, inputTokens: 1, costUsd: 0.1,
            models: [{ model: 'opus', input: 1 }],
        });
        expect((await human.runs.list({ outcome: 'failed', board: 'DEV', limit: 5 })).map((found) => found.id)).toContain(run);
        expect(await human.runs.get('nothing').catch(shown)).toMatchObject({ status: 404 });
        expect(await dispatcher.runs.list().catch(shown)).toMatchObject({ status: 403 });
    });

    it('runs the owner routes', async () => {
        expect(await human.admin.config()).toMatchObject({ version: 1, appliedBy: 'human' });
        expect(await human.admin.applyConfig(exampleConfig())).toMatchObject({ version: 2 });

        const token = await human.admin.createToken({ name: 'dispatch-ops', role: 'dispatcher', days: 1 });
        expect(token.token).toMatch(/^kanban_/);
        expect((await human.admin.tokens()).map((found) => found.name)).toContain('dispatch-ops');
        expect(await human.admin.revokeToken(token.id)).toEqual({ revoked: true });
        expect(await human.admin.archive({ boards: ['DEV'], days: 30 })).toEqual([]);

        expect(await dispatcher.dispatch.event({ level: 'error', message: 'a run failed', ticket: 'DEV-1' })).toEqual({ added: true });
        expect(await dispatcher.dispatch.event({ level: 'error', message: 'a run failed', ticket: 'DEV-1' })).toEqual({ added: false });
        expect(await human.admin.outbox(5)).toEqual([expect.objectContaining({ level: 'error', message: '[dispatch-test] a run failed', ticket: 'DEV-1', delivered: [], failed: [], once: false, doneAt: null })]);
    });

    it('throws an ApiError with the status, the exit code and the kind of error', async () => {
        expect(await human.ticket('DEV-999').catch(shown)).toEqual({ status: 404, code: 3, error: 'NotFoundError' });
        expect(await dispatcher.update('DEV-1', { title: 'x' }).catch(shown)).toEqual({ status: 403, code: 7, error: 'ForbiddenError' });
        expect(await new KanbanClient({ url: server.url, token: 'nope' }).boards().catch(shown)).toEqual({ status: 401, code: 7, error: 'UnauthorizedError' });
    });

    it('gives code 1 when the server cannot be reached', async () => {
        const error = await new KanbanClient({ url: 'http://127.0.0.1:1', token: 't' }).boards().catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(ApiError);
        expect(error).toMatchObject({ status: 0, code: 1, error: 'ConnectionError', message: expect.stringContaining('http://127.0.0.1:1') });
    });
});

describe('the client and versions', () => {
    it('reads the version with the markdown and attachments, and writes only to the version it read', async () => {
        const { id } = await human.createTicket({ board: 'DEV', title: 'Versioned', priority: 5, content: '# One' });
        const read = await human.contentWithVersion(id);
        expect(read).toEqual({ content: '# One', version: 1 });

        const attached = await human.attach(id, 'a.md', new TextEncoder().encode('a'), { ifVersion: read.version });
        expect(attached.version).toBe(2);
        expect(await human.attachmentWithVersion(id, 'a.md')).toEqual({ bytes: new TextEncoder().encode('a'), version: 2 });

        expect(await human.update(id, { content: '# Stale' }, { ifVersion: 1 }).catch(shown)).toEqual({ status: 409, code: 5, error: 'ConflictError' });
        expect((await human.update(id, { content: '# Two' }, { ifVersion: 2 })).version).toBe(3);
        expect((await human.detach(id, 'a.md', { ifVersion: 3 })).version).toBe(4);
    });
});

describe('a server that does not answer', () => {
    it('fails the call with code 1 once the timeout is over', async () => {
        const silent = createServer(() => {});
        await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
        onTestFinished(() => new Promise<void>((resolve) => {
            silent.closeAllConnections();
            silent.close(() => resolve());
        }));
        const { port } = silent.address() as { port: number };

        const started = Date.now();
        const error = await new KanbanClient({ url: `http://127.0.0.1:${port}`, token: 't', timeoutMs: 200 }).boards().catch((caught: unknown) => caught);

        expect(error).toMatchObject({ code: 1, error: 'ConnectionError', message: expect.stringContaining('200 ms') });
        expect(Date.now() - started).toBeLessThan(2000);
    });

    it('takes its timeout from KANBAN_TIMEOUT_MS', () => {
        expect(clientSettings({ KANBAN_URL: 'http://x', KANBAN_TOKEN: 't', KANBAN_TIMEOUT_MS: '500' })).toEqual({ url: 'http://x', token: 't', timeoutMs: 500 });
    });
});

describe('client settings', () => {
    function home(saved?: unknown) {
        const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-home-'));
        onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));

        if (saved !== undefined) {
            fs.mkdirSync(join(dir, '.config/kanban'), { recursive: true });
            fs.writeFileSync(join(dir, '.config/kanban/client.json'), typeof saved === 'string' ? saved : JSON.stringify(saved));
        }

        return dir;
    }

    it('come from the environment first, then from client.json, one by one', () => {
        const saved = home({ url: 'http://saved', token: 'saved-token' });

        expect(clientSettings({ HOME: saved, KANBAN_URL: 'http://env', KANBAN_TOKEN: 'env-token' })).toEqual({ url: 'http://env', token: 'env-token' });
        expect(clientSettings({ HOME: saved })).toEqual({ url: 'http://saved', token: 'saved-token' });
        expect(clientSettings({ HOME: saved, KANBAN_TOKEN: 'env-token' })).toEqual({ url: 'http://saved', token: 'env-token' });
    });

    it('fail with code 4 when something is missing, or client.json is not JSON', () => {
        const fail = (env: NodeJS.ProcessEnv) => {
            try {
                clientSettings(env);
                return undefined;
            } catch (error) {
                return shown(error);
            }
        };

        expect(fail({ HOME: home() })).toMatchObject({ code: 4, error: 'ConfigError' });
        expect(fail({ HOME: home({ url: 'http://saved' }) })).toMatchObject({ code: 4 });
        expect(fail({ HOME: home('{ not json') })).toMatchObject({ code: 4 });
    });
});
