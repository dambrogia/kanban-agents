import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, inject, it, onTestFinished } from 'vitest';
import { createTestDatabase } from '@kanban-agents/store/testing';
import { spawnTestServer, startTestServer, type TestServer } from '../../src/testing.js';
import { caller, exampleConfig } from '../support.js';

const ALL_LEVELS = ['info', 'action', 'warn', 'error', 'critical'];

/** A new database on the test postgres, dropped after the test. */
async function database(): Promise<string> {
    const created = await createTestDatabase(inject('postgres'));
    onTestFinished(() => created.drop());
    return created.url;
}

/** A webhook receiver that counts what it gets by key. */
async function hook() {
    const received = new Map<string, number>();
    const http = createServer((request, response) => {
        let data = '';
        request.on('data', (chunk) => { data += chunk; });
        request.on('end', () => {
            const { key } = JSON.parse(data || '{}') as { key: string };
            received.set(key, (received.get(key) ?? 0) + 1);
            response.writeHead(204).end();
        });
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => new Promise<void>((resolve) => http.close(() => resolve())));

    return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, received };
}

/** The example config with triage, a start status where the owner decides, and every level sent to url. */
function config(url?: string) {
    const value = exampleConfig();
    value.boards.development.columns.todo.statuses.triage = {
        label: 'Triage', staleAfterMinutes: null, takenStaleAfterMinutes: null, hitl: 'by-design', edges: { ready: 'Accepted' },
    };
    value.notify = url === undefined ? [] : [{ type: 'webhook', name: 'hook', levels: ALL_LEVELS, url }];
    return value;
}

/** Two server processes on one new database, stopped after the test. */
async function twoServers(url?: string) {
    const shared = await database();
    const first = await spawnTestServer(config(url), { database: shared });
    onTestFinished(() => first.close());
    const second = await spawnTestServer(undefined, { database: shared });
    onTestFinished(() => second.close());

    return { first, second, callFirst: caller(first), callSecond: caller(second) };
}

describe('two servers on one postgres', { timeout: 60_000 }, () => {
    it('send each notification once, whichever server it came through', async () => {
        const sink = await hook();
        const { first, second, callFirst, callSecond } = await twoServers(sink.url);

        for (let index = 0; index < 6; index++) {
            const call = index % 2 === 0 ? callFirst : callSecond;
            const server = index % 2 === 0 ? first : second;
            expect((await call(server.dispatcher, 'POST', '/dispatch/events', { level: 'error', message: `run ${index} failed`, key: `k${index}` })).body).toEqual({ added: true });
        }

        // a dispatcher files a ticket where the owner decides: a core event
        expect((await callSecond(second.dispatcher, 'POST', '/tickets', { board: 'DEV', title: 'Merge conflict', priority: 1, status: 'triage' })).status).toBe(201);

        await first.runWorkers();
        await second.runWorkers();
        // a little longer, so a second send would have arrived
        await new Promise((resolve) => setTimeout(resolve, 2500));

        const outbox = (await callFirst(first.human, 'GET', '/admin/outbox?limit=100')).body as { key: string; doneAt: string | null }[];
        expect(outbox).toHaveLength(7);
        expect(outbox.every((entry) => entry.doneAt !== null)).toBe(true);
        expect(sink.received.size).toBe(7);
        expect([...sink.received.values()].every((count) => count === 1)).toBe(true);
        expect([...sink.received.keys()]).toContainEqual(expect.stringMatching(/^waiting:DEV-1:triage:/));
    });

    it('add one entry for events with the same key sent at once', async () => {
        const { first, second, callFirst, callSecond } = await twoServers();

        const replies = await Promise.all(Array.from({ length: 20 }, (_, index) => index % 2 === 0
            ? callFirst(first.dispatcher, 'POST', '/dispatch/events', { level: 'warn', message: 'disk almost full', key: 'disk' })
            : callSecond(second.dispatcher, 'POST', '/dispatch/events', { level: 'warn', message: 'disk almost full', key: 'disk' })));

        expect(replies.every((reply) => reply.status === 200)).toBe(true);
        expect(replies.filter((reply) => reply.body.added === true)).toHaveLength(1);

        const outbox = (await callSecond(second.human, 'GET', '/admin/outbox?limit=100')).body as { key: string }[];
        expect(outbox.filter((entry) => entry.key.endsWith(':disk'))).toHaveLength(1);
    });

    it('never pop the same ticket twice', async () => {
        const { first, second, callFirst, callSecond } = await twoServers();

        for (let index = 0; index < 12; index++) {
            await callFirst(first.human, 'POST', '/tickets', { board: 'DEV', title: `t${index}`, priority: 1, status: 'ready' });
        }

        const popped = await Promise.all(Array.from({ length: 20 }, (_, index) => index % 2 === 0
            ? callFirst(first.dispatcher, 'POST', '/dispatch/pop', { boards: ['DEV'], maxTaken: 100 })
            : callSecond(second.dispatcher, 'POST', '/dispatch/pop', { boards: ['DEV'], maxTaken: 100 })));

        expect(popped.every((reply) => reply.status === 200)).toBe(true);
        const ids = popped.map((reply) => reply.body?.id).filter((id): id is string => id !== undefined);
        expect(ids).toHaveLength(12);
        expect(new Set(ids).size).toBe(12);
    });
});

describe('the workers lease', { timeout: 60_000 }, () => {
    it('lets only one server run the workers, and the other takes over once it closes', async () => {
        const sink = await hook();
        const shared = await database();
        const first = await startTestServer(config(sink.url), { database: shared });
        let firstClosed = false;
        onTestFinished(() => firstClosed ? undefined : first.close());
        const second: TestServer = await startTestServer(undefined, { database: shared });
        onTestFinished(() => second.close());
        const call = caller(second);

        // the first takes the lease, with nothing to send yet
        await first.runWorkers();
        expect((await call(second.dispatcher, 'POST', '/dispatch/events', { level: 'error', message: 'a run failed', key: 'run' })).body).toEqual({ added: true });

        await second.runWorkers();
        expect(sink.received.size).toBe(0);
        expect((await call(second.human, 'GET', '/admin/outbox')).body).toMatchObject([{ attempts: 0, doneAt: null }]);

        // closing gives up the lease
        await first.close();
        firstClosed = true;
        await second.runWorkers();

        expect([...sink.received.values()]).toEqual([1]);
        expect((await call(second.human, 'GET', '/admin/outbox')).body).toMatchObject([{ attempts: 1, doneAt: expect.any(String) }]);
    });
});

describe('the API on postgres', { timeout: 60_000 }, () => {
    it('creates, moves, searches, attaches, and refuses a write on an old version', async () => {
        const started = await startTestServer(config(), { database: await database() });
        onTestFinished(() => started.close());
        const call = caller(started);
        const { human } = started;

        expect((await call(human, 'POST', '/tickets', { board: 'DEV', title: 'Fix the café login', priority: 1, status: 'ready', content: '# Spec\n\nRésumé of the bug.\n' })).status).toBe(201);
        expect((await call(human, 'POST', '/tickets', { board: 'DEV', title: 'Other', priority: 2, status: 'ready' })).status).toBe(201);
        expect((await call(human, 'POST', '/tickets/DEV-1/move', { to: 'in-progress' })).body).toMatchObject({ status: 'in-progress' });

        // accents and case are ignored, and only whole words match
        const found = (await call(human, 'GET', '/search?q=CAFE%20resume')).body;
        expect(found).toMatchObject({ total: 1, hits: [{ id: 'DEV-1', status: 'in-progress' }] });
        expect((await call(human, 'GET', '/search?q=caf')).body.total).toBe(0);

        const bytes = new TextEncoder().encode('steps to reproduce: zanzibar\n');
        const put = await call(human, 'PUT', '/tickets/DEV-2/attachments/notes%2F1.md', undefined, { bytes });
        expect(put.body).toMatchObject({ attachment: { name: 'notes/1.md', isText: true } });
        expect((await call(human, 'GET', '/search?q=zanzibar')).body).toMatchObject({ total: 1, hits: [{ id: 'DEV-2' }] });

        const view = await fetch(`${started.url}/tickets/DEV-2`, { headers: { Authorization: `Bearer ${human}` } });
        const etag = view.headers.get('etag')!;
        expect(etag).toBe(`"${put.body.version}"`);

        const patch = (ifMatch: string) => fetch(`${started.url}/tickets/DEV-2`, {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${human}`, 'Content-Type': 'application/json', 'If-Match': ifMatch },
            body: JSON.stringify({ title: 'Renamed' }),
        });
        expect((await patch(etag)).status).toBe(200);
        const stale = await patch(etag);
        expect(stale.status).toBe(409);
        expect(await stale.json()).toMatchObject({ error: 'ConflictError', code: 5 });

        const got = await fetch(`${started.url}/tickets/DEV-2/attachments/notes%2F1.md`, { headers: { Authorization: `Bearer ${human}` } });
        expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes);
    });
});
