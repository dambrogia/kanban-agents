import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Storage } from '@kanban-agents/core';
import { createApp } from '../src/app.js';
import { server } from './support.js';

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

const raw = (url: string, token: string, method: string, path: string, init: { body?: string; type?: string; headers?: Record<string, string> } = {}) =>
    fetch(`${url}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(init.type === undefined ? {} : { 'Content-Type': init.type }), ...init.headers },
        ...(init.body === undefined ? {} : { body: init.body }),
    });

describe('bad requests', () => {
    it('get 400 for malformed JSON, and 415 for a body that is not JSON', async () => {
        const { server: started } = await server();
        const malformed = await raw(started.url, started.human, 'POST', '/tickets', { body: '{bad', type: 'application/json' });
        const plain = await raw(started.url, started.human, 'POST', '/tickets', { body: 'title', type: 'text/plain' });

        expect([malformed.status, await malformed.json()]).toEqual([400, expect.objectContaining({ error: 'InvalidError', code: 1 })]);
        expect([plain.status, (await plain.json() as any).code]).toEqual([415, 1]);
    });

    it('get 400 for token lifetimes out of range', async () => {
        const { server: started, call } = await server();

        expect(await call(started.human, 'POST', '/admin/tokens', { name: 'long', role: 'human', days: 3651 })).toMatchObject({ status: 400, body: { code: 1 } });
        expect((await call(started.human, 'POST', '/admin/tokens', { name: 'long', role: 'human', days: 3650 })).status).toBe(201);
    });

    it('are refused at 413 when the body is too large, before it is read', async () => {
        const { server: started, call } = await server((config) => {
            config.limits = { attachmentBytes: 100 };
        });
        await call(started.human, 'POST', '/tickets', { board: 'DEV', title: 'a', priority: 1 });

        const attachment = await call(started.human, 'PUT', '/tickets/DEV-1/attachments/big.bin', undefined, { bytes: new Uint8Array(1000) });
        expect(attachment).toMatchObject({ status: 413, body: { error: 'TooLargeError', code: 8 } });

        const json = await raw(started.url, started.human, 'PATCH', '/tickets/DEV-1', {
            body: JSON.stringify({ title: 'x'.repeat(2 * 1024 * 1024) }), type: 'application/json',
        });
        expect([json.status, (await json.json() as any).code]).toEqual([413, 8]);
    });

    it("tell the caller nothing about the server's own failures", async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const broken: Storage = {
            transaction: async () => { throw new Error('SQLITE_CORRUPT: database disk image is malformed at /var/lib/kanban'); },
            longRead: async () => { throw new Error('SQLITE_CORRUPT: database disk image is malformed at /var/lib/kanban'); },
            close: async () => {},
        };
        const response = await createApp(broken).app.request('/boards', { headers: { Authorization: 'Bearer kanban_x' } });
        const body = await response.json() as any;

        expect(response.status).toBe(500);
        expect(body).toEqual({ error: 'InternalError', message: expect.any(String), code: 1 });
        expect(body.message).not.toContain('SQLITE');
        expect(console.error).toHaveBeenCalled();
    });
});

describe('versions', () => {
    it('come as an ETag, and If-Match refuses a write to a ticket that changed', async () => {
        const { server: started, call } = await server();
        await call(started.human, 'POST', '/tickets', { board: 'DEV', title: 'a', priority: 1, content: '# One' });

        const details = await raw(started.url, started.human, 'GET', '/tickets/DEV-1');
        const content = await raw(started.url, started.human, 'GET', '/tickets/DEV-1/content');
        expect([details.headers.get('etag'), content.headers.get('etag')]).toEqual(['"1"', '"1"']);

        const patch = (version: string, title: string) => raw(started.url, started.human, 'PATCH', '/tickets/DEV-1', {
            body: JSON.stringify({ title }), type: 'application/json', headers: { 'If-Match': version },
        });
        expect((await patch('"1"', 'two')).status).toBe(200);
        expect([(await patch('"1"', 'stale')).status]).toEqual([409]);
        expect((await patch('nope', 'x')).status).toBe(400);

        const attach = await raw(started.url, started.human, 'PUT', '/tickets/DEV-1/attachments/a.md', {
            body: 'a', type: 'application/octet-stream', headers: { 'If-Match': '"2"' },
        });
        expect(await attach.json()).toMatchObject({ attachment: { name: 'a.md' }, version: 3 });

        const stale = await raw(started.url, started.human, 'DELETE', '/tickets/DEV-1/attachments/a.md', { headers: { 'If-Match': '"2"' } });
        expect(stale.status).toBe(409);
        const detach = await raw(started.url, started.human, 'DELETE', '/tickets/DEV-1/attachments/a.md', { headers: { 'If-Match': '"3"' } });
        expect(await detach.json()).toEqual({ attachments: [], version: 4 });

        const got = await raw(started.url, started.human, 'GET', '/tickets/DEV-1/content');
        expect(got.headers.get('etag')).toBe('"4"');
    });
});

describe('archive', () => {
    it('takes its boards as a list', async () => {
        const { server: started, call } = await server();

        expect(await call(started.human, 'POST', '/admin/archive', { boards: ['DEV'], days: 30 })).toMatchObject({ status: 200, body: [] });
        expect((await call(started.human, 'POST', '/admin/archive', { boards: 'DEV', days: 30 })).status).toBe(400);
    });
});

describe('old agent tokens', () => {
    it('are deleted a week after they were revoked or expired, when a new one is made', async () => {
        const { server: started, call } = await server();
        const { human, dispatcher } = started;
        await call(human, 'POST', '/tickets', { board: 'DEV', title: 'a', priority: 1, status: 'ready' });
        await call(dispatcher, 'POST', '/dispatch/pop', { boards: ['DEV'] });
        await call(dispatcher, 'POST', '/dispatch/tickets/DEV-1/hold', { by: 'run-1' });
        const old = (await call(dispatcher, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-1', run: 'r1', name: 'builder', minutes: 30 })).body;
        await call(dispatcher, 'DELETE', `/dispatch/agent-tokens/${old.id}`);

        const ids = async () => (await call(human, 'GET', '/admin/tokens')).body.map((token: any) => token.id);
        await call(dispatcher, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-1', run: 'r2', name: 'builder', minutes: 30 });
        expect(await ids()).toContain(old.id);

        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 8 * 24 * 3_600_000 });
        await call(dispatcher, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-1', run: 'r3', name: 'builder', minutes: 30 });
        expect(await ids()).not.toContain(old.id);
    });
});
