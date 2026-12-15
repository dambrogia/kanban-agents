import * as fs from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { notify } from '#src/hooks';
import { tick } from '#src/tick';
import { hooks, notifications, product, type Product } from './support/product.js';

const run = (p: Product) => tick(p.config, { wait: true });

describe('notifications', () => {
    it('go through the server, with their ticket, and never through the notify hook while the server is up', async () => {
        const p = await product();
        p.prompt('todo', 'ready', 'DO: print {"is_error":true,"api_error":"x","result":"Failed to authenticate"}', 'DO: exit 1');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(await notifications(p)).toContainEqual(expect.objectContaining({
            level: 'critical', ticket: 'DEV-1', message: expect.stringMatching(/^\[dispatch-test\] The agent login expired during the run of DEV-1/),
        }));
        expect(hooks(p).filter((line) => line.startsWith('notify'))).toEqual([]);
    });

    it('reach the sinks of the board config, sent by the server', async () => {
        const received: unknown[] = [];
        const sink = createServer((request: IncomingMessage, response) => {
            let body = '';
            request.on('data', (chunk) => { body += chunk; });
            request.on('end', () => {
                received.push(JSON.parse(body));
                response.end('ok');
            });
        });
        await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
        onTestFinished(() => new Promise<void>((resolve) => sink.close(() => resolve())));

        const p = await product();
        p.board((config) => {
            config.notify = [{ type: 'webhook', levels: ['action'], url: `http://127.0.0.1:${(sink.address() as AddressInfo).port}/hook` }];
        });
        p.prompt('todo', 'ready', 'DO: block waiting on the owner');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        // the server's workers send the outbox every second
        for (let waited = 0; received.length === 0 && waited < 10_000; waited += 100) {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }

        expect(received).toEqual([expect.objectContaining({
            level: 'action', ticket: 'DEV-1', message: 'DEV-1 "a" is waiting on you: waiting on the owner', key: expect.stringMatching(/^asks:DEV-1:/),
        })]);
        expect((await notifications(p)).find(({ key }) => key.startsWith('asks:'))?.delivered).toEqual(['webhook-1']);
    });

    it("carry the dispatcher's name in front, unlike the server's own", async () => {
        const p = await product();
        p.prompt('todo', 'ready', 'DO: block waiting on the owner');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);
        await notify(p.config, 'warn', 'something happened', { ticket: 'DEV-1' });

        const all = await notifications(p);
        expect(all.find(({ key }) => key.startsWith('asks:'))?.message).toBe('DEV-1 "a" is waiting on you: waiting on the owner');
        expect(all.find(({ key }) => key.startsWith('event:'))).toMatchObject({ level: 'warn', ticket: 'DEV-1', message: '[dispatch-test] something happened' });
    });
});

describe('the notify hook', () => {
    /** Errors are logged to stderr: kept out of the test output. */
    const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});
    const notifyLines = (p: Product) => hooks(p).filter((line) => line.startsWith('notify'));

    it("carries the notification when the server rejects the dispatcher's token", async () => {
        const p = await product();
        quiet();
        const own = (p.cli('token', 'list') as { id: string; name: string }[]).find(({ name }) => name === 'dispatch-test')!;
        p.cli('token', 'revoke', own.id);

        await notify(p.config, 'error', 'the run failed');

        expect(notifyLines(p)).toEqual(['notify error the run failed']);
        expect(await notifications(p)).toEqual([]);
    });

    it('carries the notification when the dispatcher has no token at all', async () => {
        const p = await product();
        quiet();
        const home = fs.mkdtempSync(join(tmpdir(), 'kanban-home-'));
        const saved = process.env.HOME;
        process.env.HOME = home;
        process.env.KANBAN_TOKEN = '';
        onTestFinished(() => {
            process.env.HOME = saved;
            fs.rmSync(home, { recursive: true, force: true });
        });

        await notify(p.config, 'error', 'the run failed');

        expect(notifyLines(p)).toEqual(['notify error the run failed']);
    });

    it('stays quiet when the server refuses only because of too many notifications', async () => {
        const p = await product();
        const errors = quiet();

        for (let index = 0; index < 62; index++) {
            await notify(p.config, 'info', `notification ${index}`);
        }

        expect((await notifications(p)).filter(({ key }) => key.startsWith('event:dispatch-test:'))).toHaveLength(60);
        expect(notifyLines(p)).toEqual([]);
        expect(errors.mock.calls.flat().some((line) => String(line).includes('could not send that notification'))).toBe(true);
    });
});
