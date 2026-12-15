import * as fs from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, inject, it, onTestFinished } from 'vitest';
import { createTestDatabase } from '@kanban-agents/store/testing';
import { startTestServer } from '../../src/testing.js';
import { caller, exampleConfig, NUL_PATHS, serveUntilExit } from '../support.js';

const ALL_LEVELS = ['info', 'action', 'warn', 'error', 'critical'];
const MINUTE = 60_000;

/** A new database on the test postgres, dropped after the test. */
async function database(): Promise<string> {
    const created = await createTestDatabase(inject('postgres'));
    onTestFinished(() => created.drop());
    return created.url;
}

/** A port nothing listens on. */
function closedPort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const probe = createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address() as { port: number };
            probe.close(() => resolve(port));
        });
    });
}

describe('on postgres', { timeout: 60_000 }, () => {
    it('refuses a NUL in the URL with 400', async () => {
        const started = await startTestServer(exampleConfig(), { database: await database() });
        onTestFinished(() => started.close());
        const call = caller(started);

        await call(started.human, 'POST', '/tickets', { board: 'DEV', title: 'Fix login', priority: 2 });

        for (const path of NUL_PATHS) {
            expect(await call(started.human, 'GET', path), path).toMatchObject({ status: 400, body: { error: 'InvalidError', code: 1 } });
        }

        expect(await call(started.human, 'DELETE', '/tickets/DEV-1/attachments/a%00b')).toMatchObject({ status: 400, body: { code: 1 } });
    });

    it('records an attempt whose sink wrote a NUL in its error, and sends nothing twice', async () => {
        const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-sinks-'));
        onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
        const failing = join(dir, 'failing');
        const working = join(dir, 'working');
        const config = exampleConfig();
        config.notify = [
            { type: 'command', name: 'failing', levels: ALL_LEVELS, run: `echo x >> '${failing}'; printf 'bad\\0thing' >&2; exit 1` },
            { type: 'command', name: 'working', levels: ALL_LEVELS, run: `echo x >> '${working}'` },
        ];
        const started = await startTestServer(config, { database: await database() });
        onTestFinished(() => started.close());
        const call = caller(started);
        const runs = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;
        const entry = async () => (await call(started.human, 'GET', '/admin/outbox')).body[0];

        expect(await call(started.dispatcher, 'POST', '/dispatch/events', { level: 'error', message: 'run failed' })).toMatchObject({ status: 200 });
        const start = Date.now();

        await started.runWorkers(new Date(start));
        expect(await entry()).toMatchObject({ attempts: 1, delivered: ['working'], doneAt: null });
        expect((await entry()).lastError).toContain('failing: the command exited with 1: badthing');
        expect((await entry()).lastError).not.toContain('\0');
        expect([runs(failing), runs(working)]).toEqual([1, 1]);

        // before its retry time: nothing is sent
        await started.runWorkers(new Date(start + MINUTE / 2));
        expect([runs(failing), runs(working)]).toEqual([1, 1]);

        // after it: only the sink that failed is tried again
        await started.runWorkers(new Date(start + 2 * MINUTE));
        expect([runs(failing), runs(working)]).toEqual([2, 1]);
        expect(await entry()).toMatchObject({ attempts: 2, delivered: ['working'] });
    });
});

describe('kanban-server serve on postgres', { timeout: 60_000 }, () => {
    it('ends with code 1 when postgres can\'t be reached, without listening', async () => {
        const { code, stderr } = await serveUntilExit({ ...process.env, KANBAN_DB_URL: `postgres://kanban:kanban@127.0.0.1:${await closedPort()}/kanban` });

        expect(code).toBe(1);
        expect(stderr).toContain("the database can't be used");
        expect(stderr).not.toContain('listening on');
    });

    it('ends with code 1 when the database doesn\'t exist, without listening', async () => {
        const url = new URL(inject('postgres').url);
        url.pathname = '/kanban_no_such_database';
        const { code, stderr } = await serveUntilExit({ ...process.env, KANBAN_DB_URL: url.toString() });

        expect(code).toBe(1);
        expect(stderr).toContain("the database can't be used");
        expect(stderr).not.toContain('listening on');
    });
});
