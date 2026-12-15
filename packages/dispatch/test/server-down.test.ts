import * as fs from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { paths, readRecord } from '#src/state';
import { tick } from '#src/tick';
import { hooks, product } from './support/product.js';

afterEach(() => {
    delete process.env.TEST_SERVER_PID;
});

describe('a kanban server that is down', () => {
    it('makes the tick back off without starting anything', async () => {
        const p = await product();
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await p.stopServer();

        expect(await tick(p.config, { wait: true })).toEqual({ started: [], recovered: [], skipped: 'unreachable' });
        expect(fs.existsSync(paths(p.config).backoff())).toBe(true);
        expect(hooks(p).some((line) => line.startsWith("notify critical The kanban server can't be reached"))).toBe(true);

        // and the next tick waits it out
        expect(await tick(p.config, { wait: true })).toEqual({ started: [], recovered: [], skipped: 'backoff' });
    });

    it('stops a run, which is aborted once the server is back, without counting as a failed attempt', async () => {
        const p = await product({ maxAttempts: 1 });
        const marker = join(p.config.stateDir, 'stopped-once');
        process.env.TEST_SERVER_PID = String(p.serverPid());
        p.prompt('todo', 'ready', 'DO: move in-progress', `DO: stop-server-once ${marker}`);
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');

        expect(await tick(p.config, { wait: true })).toMatchObject({ started: ['DEV-1'] });

        // the supervisor stopped where it was, and left the hold for later
        const record = readRecord(p.config, 'DEV-1');
        expect(record.run).toMatchObject({ unreachable: true });
        expect(record.attempts).toEqual({});
        expect(fs.existsSync(paths(p.config).backoff())).toBe(true);
        expect(hooks(p).some((line) => line.startsWith("notify critical The kanban server can't be reached, during the run of DEV-1"))).toBe(true);

        await p.restartServer();
        fs.rmSync(paths(p.config).backoff());

        // with maxAttempts 1, a counted failure would block the ticket instead of running it again
        expect(await tick(p.config, { wait: true })).toMatchObject({ recovered: ['DEV-1'], started: ['DEV-1'] });
        const ticket = p.cli('ticket', 'view', 'DEV-1');
        expect(ticket).toMatchObject({ status: 'in-progress', blocked: false });
        expect(ticket.log.find((entry: { type: string }) => entry.type === 'abort'))
            .toMatchObject({ reason: expect.stringContaining("couldn't be reached") });
        expect(readRecord(p.config, 'DEV-1')).toEqual({ ticket: 'DEV-1', attempts: {}, conflicts: [] });
    });
});
