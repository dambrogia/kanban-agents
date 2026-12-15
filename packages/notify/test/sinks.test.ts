import { createHmac } from 'node:crypto';
import * as fs from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SinkConfig } from '@kanban-agents/core';
import { createSinks, type Message } from '../src/index.js';

type Received = { method: string; url: string; headers: IncomingMessage['headers']; body: string };

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
});

/** A local HTTP server that records requests and answers with the given status and body. */
async function fake(status = 200, body = '{"ok":true}') {
    const received: Received[] = [];
    const server = createServer((request, response) => {
        let data = '';
        request.on('data', (chunk) => { data += chunk; });
        request.on('end', () => {
            received.push({ method: request.method!, url: request.url!, headers: request.headers, body: data });
            response.writeHead(status, { 'Content-Type': 'application/json' }).end(body);
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(() => new Promise((resolve) => server.close(() => resolve())));

    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

const message: Message = { key: 'waiting:DEV-1:in-review:3', level: 'action', message: 'DEV-1 "Fix login" is waiting on you', ticket: 'DEV-1', at: '2026-06-15T12:00:00.000Z' };

/** A sink of one config without its name and levels, which default to test and action. */
type WithoutName<T> = T extends unknown ? Omit<T, 'name' | 'levels'> & { name?: string; levels?: SinkConfig['levels'] } : never;
const sink = (config: WithoutName<SinkConfig>, env: NodeJS.ProcessEnv = {}) =>
    createSinks([{ name: 'test', levels: ['action'], ...config } as SinkConfig], env)[0]!;

describe('telegram', () => {
    const env = { BOT: 'secret-bot-token', CHAT: '4242' };

    it('sends the level and the message to the chat', async () => {
        const api = await fake();
        await sink({ type: 'telegram', botTokenEnv: 'BOT', chatIdEnv: 'CHAT', apiUrl: api.url }, env).send(message);

        expect(api.received).toHaveLength(1);
        expect(api.received[0]).toMatchObject({ method: 'POST', url: '/botsecret-bot-token/sendMessage' });
        expect(JSON.parse(api.received[0]!.body)).toEqual({ chat_id: '4242', text: '[action] DEV-1 "Fix login" is waiting on you' });
    });

    it("fails on an error answer, with Telegram's description but not the token", async () => {
        const api = await fake(401, '{"ok":false,"description":"Unauthorized"}');
        const sent = sink({ type: 'telegram', botTokenEnv: 'BOT', chatIdEnv: 'CHAT', apiUrl: api.url }, env).send(message);

        await expect(sent).rejects.toThrow('Telegram answered 401: Unauthorized');
        await expect(sent).rejects.not.toThrow(/secret-bot-token/);
    });

    it('fails when its variables are not set', async () => {
        const api = await fake();

        await expect(sink({ type: 'telegram', botTokenEnv: 'BOT', chatIdEnv: 'CHAT', apiUrl: api.url }, { CHAT: '1' }).send(message))
            .rejects.toThrow('BOT is not set on the server');
        await expect(sink({ type: 'telegram', botTokenEnv: 'BOT', chatIdEnv: 'CHAT', apiUrl: api.url }, { BOT: 'x', CHAT: '' }).send(message))
            .rejects.toThrow('CHAT is not set on the server');
        expect(api.received).toEqual([]);
    });
});

describe('webhook', () => {
    it('posts the message as JSON', async () => {
        const hook = await fake();
        await sink({ type: 'webhook', url: `${hook.url}/kanban` }).send(message);

        expect(hook.received[0]).toMatchObject({ method: 'POST', url: '/kanban' });
        expect(hook.received[0]!.headers['content-type']).toBe('application/json');
        expect(hook.received[0]!.headers['x-kanban-signature']).toBeUndefined();
        expect(JSON.parse(hook.received[0]!.body)).toEqual(message);
    });

    it('signs the body with the secret', async () => {
        const hook = await fake();
        await sink({ type: 'webhook', url: hook.url, secretEnv: 'HOOK_SECRET' }, { HOOK_SECRET: 's3' }).send(message);

        const { body, headers } = hook.received[0]!;
        expect(headers['x-kanban-signature']).toBe(`sha256=${createHmac('sha256', 's3').update(body).digest('hex')}`);
    });

    it('fails on an error answer, or a missing secret', async () => {
        const hook = await fake(503);

        await expect(sink({ type: 'webhook', url: hook.url }).send(message)).rejects.toThrow(`${hook.url} answered 503`);
        await expect(sink({ type: 'webhook', url: hook.url, secretEnv: 'HOOK_SECRET' }).send(message)).rejects.toThrow('HOOK_SECRET is not set');
    });
});

describe('command', () => {
    it('runs with the message in its environment', async () => {
        const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-notify-'));
        closers.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
        const out = join(dir, 'out');

        await sink({ type: 'command', run: `printf '%s|%s|%s' "$KANBAN_NOTIFY_LEVEL" "$KANBAN_NOTIFY_MESSAGE" "$KANBAN_NOTIFY_TICKET" > ${out}` }).send(message);
        expect(fs.readFileSync(out, 'utf8')).toBe('action|DEV-1 "Fix login" is waiting on you|DEV-1');

        await sink({ type: 'command', run: `printf '%s' "$KANBAN_NOTIFY_TICKET" > ${out}` }).send({ ...message, ticket: undefined });
        expect(fs.readFileSync(out, 'utf8')).toBe('');
    });

    it('fails on a non-zero exit, with what it printed to stderr', async () => {
        await expect(sink({ type: 'command', run: 'echo "no route to phone" >&2; exit 3' }).send(message))
            .rejects.toThrow(/exited with 3: no route to phone/);
    });
});

describe('createSinks', () => {
    it('keeps the name and levels of each sink, in order', () => {
        const sinks = createSinks([
            { type: 'webhook', name: 'ops', levels: ['critical'], url: 'http://127.0.0.1:1' },
            { type: 'command', name: 'phone', levels: ['action', 'error'], run: 'true' },
        ]);

        expect(sinks.map(({ name, levels }) => ({ name, levels }))).toEqual([
            { name: 'ops', levels: ['critical'] },
            { name: 'phone', levels: ['action', 'error'] },
        ]);
    });
});
