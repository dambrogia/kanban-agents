import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { SqliteStorage } from '@kanban-agents/store';
import { startServer } from '../src/index.js';
import { startTestServer } from '../src/testing.js';
import { caller, exampleConfig, server } from './support.js';

const bin = fileURLToPath(new URL('../dist/bin/kanban-server.js', import.meta.url));

function tempDir(): string {
    const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-api-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

describe('errors', () => {
    it('come with the status and the exit code of the CLI', async () => {
        const { server: started, call } = await server((config) => {
            config.limits = { ticketBytes: 10, attachmentBytes: 5 };
        });
        const { human } = started;
        await call(human, 'POST', '/tickets', { board: 'DEV', title: 'a', priority: 1, status: 'ready' });

        expect(await call(human, 'GET', '/tickets/DEV-99')).toMatchObject({ status: 404, body: { error: 'NotFoundError', code: 3 } });
        expect(await call(human, 'POST', '/tickets/DEV-1/move', { to: 'done' })).toMatchObject({ status: 422, body: { error: 'MoveError', code: 2 } });
        expect(await call(human, 'POST', '/tickets/DEV-1/move', { to: 'cancelled', from: 'backlog' })).toMatchObject({ status: 409, body: { error: 'ConflictError', code: 5 } });
        // the request doesn't fit the route, and the input breaks a rule of the board
        expect(await call(human, 'POST', '/tickets', { board: 'DEV', title: 'a', priority: 0 })).toMatchObject({ status: 400, body: { error: 'InvalidError', code: 1 } });
        expect(await call(human, 'PATCH', '/tickets/DEV-1', { title: 'x'.repeat(201) })).toMatchObject({ status: 400, body: { error: 'InvalidError', code: 1 } });
        expect(await call(human, 'PATCH', '/tickets/DEV-1', { content: 'x'.repeat(11) })).toMatchObject({ status: 413, body: { error: 'TooLargeError', code: 8 } });
        expect(await call(human, 'PUT', '/tickets/DEV-1/attachments/a.md', undefined, { bytes: new Uint8Array(6) }))
            .toMatchObject({ status: 413, body: { error: 'TooLargeError', code: 8 } });
        expect(await call(human, 'POST', '/admin/config', { boards: {} })).toMatchObject({ status: 400, body: { error: 'ConfigError', code: 4 } });
    });

    it('say that a config is needed before anything else works', async () => {
        const started = await startTestServer();
        onTestFinished(() => started.close());
        const call = caller(started);

        expect(await call(started.human, 'GET', '/boards')).toMatchObject({ status: 503, body: { error: 'NoConfigError', code: 4 } });
        expect((await call(started.human, 'GET', '/admin/config')).body).toBeNull();
        await started.applyConfig(exampleConfig());
        expect((await call(started.human, 'GET', '/boards')).status).toBe(200);
    });
});

describe('config apply', () => {
    it('is refused while a ticket is on a board or in a status that the config drops', async () => {
        const { server: started, config, call } = await server();
        const { human } = started;
        await call(human, 'POST', '/tickets', { board: 'DEV', title: 'waiting', priority: 1, status: 'backlog' });

        const withoutBoard = { ...config, boards: { support: { ...config.boards.development, prefix: 'SUP' } } };
        const refusedBoard = await call(human, 'POST', '/admin/config', withoutBoard);
        expect(refusedBoard).toMatchObject({ status: 400, body: { error: 'ConfigError', code: 4, message: expect.stringContaining('DEV-1 (development, backlog)') } });

        const withoutBacklog = structuredClone(config);
        const todo = withoutBacklog.boards.development.columns.todo.statuses;
        delete todo.backlog;
        delete todo.ready.edges.backlog;
        delete withoutBacklog.boards.development.columns.complete.statuses.cancelled.edges.backlog;
        expect((await call(human, 'POST', '/admin/config', withoutBacklog)).status).toBe(400);

        // once the ticket has moved on, the same config is fine
        await call(human, 'POST', '/tickets/DEV-1/move', { to: 'ready' });
        expect((await call(human, 'POST', '/admin/config', withoutBacklog)).body).toMatchObject({ version: 2, appliedBy: 'human' });
        expect((await call(human, 'GET', '/admin/config')).body).toMatchObject({ version: 2, config: withoutBacklog });
        expect((await call(human, 'GET', '/boards/DEV/statuses')).body.map((status: { id: string }) => status.id)).not.toContain('backlog');
    });

    it('takes effect for the calls after it', async () => {
        const { server: started, config, call } = await server();
        const changed = structuredClone(config);
        changed.boards.development.wipLimit = 7;

        expect((await call(started.human, 'GET', '/boards/DEV')).body.wipLimit).toBe(3);
        await call(started.human, 'POST', '/admin/config', changed);
        expect((await call(started.human, 'GET', '/boards/DEV')).body.wipLimit).toBe(7);
    });
});

describe('admin tokens', () => {
    it('show their secret once, and can be revoked', async () => {
        const { server: started, call } = await server();
        const created = await call(started.human, 'POST', '/admin/tokens', { name: 'dispatch-ops', role: 'dispatcher', days: 1 });

        expect(created).toMatchObject({ status: 201, body: { name: 'dispatch-ops', role: 'dispatcher', token: expect.stringMatching(/^kanban_/), expiresAt: expect.any(String) } });
        expect((await call(created.body.token, 'GET', '/whoami')).body).toMatchObject({ name: 'dispatch-ops', role: 'dispatcher' });

        const listed = (await call(started.human, 'GET', '/admin/tokens')).body;
        expect(listed.map((token: { name: string }) => token.name)).toEqual(expect.arrayContaining(['human', 'dispatch-test', 'dispatch-ops']));
        expect(JSON.stringify(listed)).not.toContain(created.body.token);
        listed.forEach((token: object) => expect(Object.keys(token)).not.toEqual(expect.arrayContaining(['token'])));
        expect(Object.keys(listed[0])).not.toContain('secretHash');

        expect((await call(started.human, 'DELETE', `/admin/tokens/${created.body.id}`)).body).toEqual({ revoked: true });
        expect((await call(started.human, 'DELETE', `/admin/tokens/${created.body.id}`)).status).toBe(404);
        expect((await call(created.body.token, 'GET', '/whoami')).status).toBe(401);
        // only owner and dispatcher tokens are made here
        expect((await call(started.human, 'POST', '/admin/tokens', { name: 'agent-x', role: 'agent' })).status).toBe(400);
    });
});

describe('content and attachments', () => {
    it('come back as they were sent, also with folders and binary bytes', async () => {
        const { server: started, call } = await server();
        const { human } = started;
        await call(human, 'POST', '/tickets', { board: 'DEV', title: 'a', priority: 1, content: '# Spec\n\nDétails.\n' });

        const content = await fetch(`${started.url}/tickets/DEV-1/content`, { headers: { Authorization: `Bearer ${human}` } });
        expect(content.headers.get('content-type')).toContain('text/markdown');
        expect(await content.text()).toBe('# Spec\n\nDétails.\n');

        const bytes = new Uint8Array([0, 255, 1, 128, 10]);
        const put = await call(human, 'PUT', '/tickets/DEV-1/attachments/shots%2F1.png', undefined, { bytes });
        expect(put.body).toMatchObject({ attachment: { name: 'shots/1.png', bytes: 5, isText: false }, version: 2 });

        const got = await fetch(`${started.url}/tickets/DEV-1/attachments/shots%2F1.png`, { headers: { Authorization: `Bearer ${human}` } });
        expect(got.headers.get('x-sha256')).toBe(put.body.attachment.sha256);
        expect(got.headers.get('etag')).toBe('"2"');
        expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes);

        expect((await call(human, 'GET', '/tickets/DEV-1')).body.attachments.map((info: { name: string }) => info.name)).toEqual(['shots/1.png']);
        expect((await call(human, 'DELETE', '/tickets/DEV-1/attachments/shots%2F1.png')).body).toEqual({ attachments: [], version: 3 });
    });
});

describe('kanban-server', () => {
    it('creates a token that works against the same database', async () => {
        const dir = tempDir();
        const file = join(dir, 'kanban.db');
        const printed = JSON.parse(execFileSync(process.execPath, [bin, 'token', 'create', 'owner', '--role', 'human'], {
            encoding: 'utf8', env: { ...process.env, KANBAN_DB_URL: `sqlite:${file}` },
        }));
        expect(printed).toMatchObject({ name: 'owner', role: 'human', token: expect.stringMatching(/^kanban_/) });

        const storage = new SqliteStorage(file);
        const running = await startServer(storage, '127.0.0.1:0');
        onTestFinished(async () => {
            await running.close();
            await storage.close();
        });

        const whoami = await fetch(`${running.url}/whoami`, { headers: { Authorization: `Bearer ${printed.token}` } });
        expect(await whoami.json()).toEqual({ name: 'owner', role: 'human', scope: null, boards: null });
    });

    it('refuses a token for an agent, a bad name or days, and needs a database', { timeout: 30_000 }, () => {
        const run = (args: string[], env: NodeJS.ProcessEnv) => {
            try {
                execFileSync(process.execPath, [bin, ...args], { encoding: 'utf8', env, stdio: 'pipe' });
                return 0;
            } catch (error) {
                return (error as { status: number }).status;
            }
        };
        const { KANBAN_DB_URL: _url, ...env } = process.env;

        expect(run(['token', 'create', 'x', '--role', 'agent'], { ...env, KANBAN_DB_URL: `sqlite:${join(tempDir(), 'k.db')}` })).toBe(1);
        expect(run(['token', 'create', 'x', '--role', 'human'], env)).toBe(1);

        // the same rules as the API, for the name and the days
        const withDb = { ...env, KANBAN_DB_URL: `sqlite:${join(tempDir(), 'k.db')}` };
        expect(run(['token', 'create', 'x', '--role', 'human', '--days', 'abc'], withDb)).toBe(1);
        expect(run(['token', 'create', 'x', '--role', 'human', '--days', '0'], withDb)).toBe(1);
        expect(run(['token', 'create', 'x', '--role', 'human', '--days', '3651'], withDb)).toBe(1);
        expect(run(['token', 'create', 'Bad Name', '--role', 'human'], withDb)).toBe(1);
        expect(run(['token', 'create', 'x', '--role', 'human', '--days', '30'], withDb)).toBe(0);
    });

    it('writes the OpenAPI document', () => {
        const file = join(tempDir(), 'openapi.json');
        execFileSync(process.execPath, [bin, 'spec', file]);
        const written = JSON.parse(fs.readFileSync(file, 'utf8'));

        expect(written.openapi).toBe('3.1.0');
        expect(Object.keys(written.paths)).toEqual(expect.arrayContaining(['/boards', '/tickets/{id}/move', '/dispatch/pop', '/admin/config']));
        expect(written.paths['/dispatch/pop'].post.tags).toEqual(['human', 'dispatcher']);
    });
});
