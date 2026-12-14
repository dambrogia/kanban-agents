import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { ConfigChangedError, Kanban, validateConfig } from '@kanban-agents/core';
import { SqliteStorage } from '@kanban-agents/store';
import { createApp } from '../src/app.js';
import { createToken } from '../src/auth.js';
import { exampleConfig, server } from './support.js';

/** Drops a status from a board, and every edge to it. */
function dropStatus(config: any, board: string, status: string): void {
    for (const column of Object.values<any>(config.boards[board].columns)) {
        delete column.statuses[status];

        for (const other of Object.values<any>(column.statuses)) {
            delete other.edges[status];
        }
    }
}

describe('a config change', () => {
    it('reaches every server on the same database, and a write that raced it is refused', async () => {
        const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-config-'));
        const storage = new SqliteStorage(join(dir, 'kanban.db'));
        onTestFinished(async () => {
            await storage.close();
            fs.rmSync(dir, { recursive: true, force: true });
        });
        const { token } = await createToken(storage, { name: 'human', role: 'human' });
        const call = (app: ReturnType<typeof createApp>['app'], method: string, path: string, body?: unknown) => app.request(path, {
            method,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const a = createApp(storage).app;
        const b = createApp(storage).app;

        const first = exampleConfig();
        expect((await call(a, 'POST', '/admin/config', first)).status).toBe(200);
        expect((await (await call(b, 'GET', '/boards')).json() as any[]).map((board: any) => board.id)).toEqual(['development']);

        const second = exampleConfig();
        second.boards.ops = { ...second.boards.development, id: 'ops', prefix: 'OPS' };
        expect((await call(a, 'POST', '/admin/config', second)).status).toBe(200);
        // b read version 1 before, and uses version 2 now
        expect((await (await call(b, 'GET', '/boards')).json() as any[]).map((board: any) => board.id)).toEqual(['development', 'ops']);
        expect((await call(b, 'POST', '/tickets', { board: 'OPS', title: 'a', priority: 1 })).status).toBe(201);

        // a write that loaded version 1 before version 2 was applied
        const stale = new Kanban(storage, validateConfig(first), { configVersion: 1 });
        await expect(stale.createTicket('DEV', { title: 'late', priority: 1 })).rejects.toThrow(ConfigChangedError);
    });

    it("is refused when it changes the prefix of a board that has tickets", async () => {
        const { server: started, call } = await server();
        await call(started.human, 'POST', '/tickets', { board: 'DEV', title: 'a', priority: 1 });
        const renamed = exampleConfig();
        renamed.boards.development.prefix = 'DV';

        expect(await call(started.human, 'POST', '/admin/config', renamed)).toMatchObject({ status: 400, body: { error: 'ConfigError', code: 4, message: expect.stringContaining('prefix') } });
        expect((await call(started.human, 'GET', '/tickets/DEV-1')).status).toBe(200);
    });

    it('is refused when it drops a status that only archived tickets are in', async () => {
        const { server: started, call } = await server();
        await call(started.human, 'POST', '/tickets', { board: 'DEV', title: 'Old', priority: 1 });
        await call(started.human, 'POST', '/tickets/DEV-1/move', { to: 'cancelled' });
        // archive everything finished, however recent
        const { SqliteStorage: Storage } = await import('@kanban-agents/store');
        const storage = new Storage(`${started.dir}/kanban.db`);
        await storage.transaction(async (tx) => {
            const ticket = (await tx.ticket('DEV-1'))!;
            await tx.update({ ...ticket, archivedAt: new Date().toISOString(), version: ticket.version + 1 }, ticket.version, []);
        });
        await storage.close();

        const dropped = exampleConfig();
        dropStatus(dropped, 'development', 'cancelled');
        expect(await call(started.human, 'POST', '/admin/config', dropped)).toMatchObject({ status: 400, body: { code: 4, message: expect.stringContaining('DEV-1') } });
        expect((await call(started.human, 'GET', '/tickets/DEV-1')).body).toMatchObject({ archived: true, status: 'cancelled' });
    });
});
