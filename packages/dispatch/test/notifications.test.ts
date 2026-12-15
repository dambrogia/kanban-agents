import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, onTestFinished } from 'vitest';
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
            level: 'critical', ticket: 'DEV-1', message: expect.stringMatching(/^The agent login expired during the run of DEV-1/),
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
});
