import { createHmac } from 'node:crypto';
import * as fs from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SinkConfig } from '@kanban-agents/core';
import { createSinks, SinkError, type Message } from '../src/index.js';

type Received = { method: string; url: string; headers: IncomingMessage['headers']; body: string };

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
});

/** A local HTTP server that records requests and answers with the given status, body and headers. */
async function fake(status = 200, body = '{"ok":true}', headers: Record<string, string> = {}) {
    const received: Received[] = [];
    const server = createServer((request, response) => {
        let data = '';
        request.on('data', (chunk) => { data += chunk; });
        request.on('end', () => {
            received.push({ method: request.method!, url: request.url!, headers: request.headers, body: data });
            response.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(body);
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(() => new Promise((resolve) => server.close(() => resolve())));

    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

const message: Message = { key: 'waiting:DEV-1:in-review:3', level: 'action', message: 'DEV-1 "Fix login" is waiting on you', ticket: 'DEV-1', at: '2026-06-15T12:00:00.000Z' };

/** A sink of one config without its name and levels, which default to test and action. */
type WithoutName<T> = T extends unknown ? Omit<T, 'name' | 'levels'> & { name?: string; levels?: SinkConfig['levels'] } : never;
const sink = (config: WithoutName<SinkConfig>, env: NodeJS.ProcessEnv = {}, timeoutMs?: number) =>
    createSinks([{ name: 'test', levels: ['action'], ...config } as SinkConfig], env, { timeoutMs })[0]!;

/** The error a send failed with. */
async function failure(sent: Promise<void>): Promise<SinkError> {
    try {
        await sent;
    } catch (error) {
        return error as SinkError;
    }

    throw new Error('the send did not fail');
}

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

    it('cuts a message that is too long for Telegram', async () => {
        const api = await fake();
        await sink({ type: 'telegram', botTokenEnv: 'BOT', chatIdEnv: 'CHAT', apiUrl: api.url }, env).send({ ...message, message: 'x'.repeat(5000) });

        const { text } = JSON.parse(api.received[0]!.body) as { text: string };
        expect(text).toHaveLength(4001);
        expect(text.startsWith('[action] xxx')).toBe(true);
        expect(text.endsWith('x…')).toBe(true);
    });

    it('marks a refused message as permanent, and takes the time Telegram asks to wait', async () => {
        const refused = await fake(400, '{"ok":false,"description":"Bad Request: message is too long"}');
        const busy = await fake(429, '{"ok":false,"description":"Too Many Requests","parameters":{"retry_after":42}}');
        const down = await fake(502, '{"ok":false}');
        const send = (url: string) => sink({ type: 'telegram', botTokenEnv: 'BOT', chatIdEnv: 'CHAT', apiUrl: url }, env).send(message);

        expect(await failure(send(refused.url))).toMatchObject({ permanent: true, retryAfterMs: undefined });
        expect(await failure(send(busy.url))).toMatchObject({ permanent: false, retryAfterMs: 42_000, message: 'Telegram answered 429: Too Many Requests' });
        expect(await failure(send(down.url))).toMatchObject({ permanent: false, retryAfterMs: undefined });
    });

    it("doesn't show the URL, with its token, when Telegram can't be reached", async () => {
        const error = await failure(sink({ type: 'telegram', botTokenEnv: 'BOT', chatIdEnv: 'CHAT', apiUrl: 'http://127.0.0.1:1' }, env).send(message));

        expect(error.message).toMatch(/^Telegram could not be reached/);
        expect(error.message).not.toContain('secret-bot-token');
        expect(error.message).not.toContain('127.0.0.1');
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

    it('fails on an error answer, or a missing secret, without naming the URL', async () => {
        const hook = await fake(503);
        const error = await failure(sink({ type: 'webhook', url: `${hook.url}/T0/B0/secret-part` }).send(message));

        expect(error).toMatchObject({ message: 'the webhook answered 503', permanent: false });
        expect(error.message).not.toContain('secret-part');
        await expect(sink({ type: 'webhook', url: hook.url, secretEnv: 'HOOK_SECRET' }).send(message)).rejects.toThrow('HOOK_SECRET is not set');

        const unreachable = await failure(sink({ type: 'webhook', url: 'http://127.0.0.1:1/secret-part' }).send(message));
        expect(unreachable.message).toMatch(/^the webhook could not be reached/);
        expect(unreachable.message).not.toContain('secret-part');
    });

    it('marks a client error as permanent, but not too many requests, and takes Retry-After', async () => {
        expect(await failure(sink({ type: 'webhook', url: (await fake(404)).url }).send(message))).toMatchObject({ permanent: true });
        expect(await failure(sink({ type: 'webhook', url: (await fake(429, '{}', { 'Retry-After': '30' })).url }).send(message)))
            .toMatchObject({ permanent: false, retryAfterMs: 30_000 });
        expect(await failure(sink({ type: 'webhook', url: (await fake(408)).url }).send(message))).toMatchObject({ permanent: false });
    });

    it('takes its URL from urlEnv, for a URL that is a secret itself', async () => {
        const hook = await fake();
        await sink({ type: 'webhook', urlEnv: 'HOOK_URL' }, { HOOK_URL: `${hook.url}/services/T0/B0/x` }).send(message);

        expect(hook.received[0]).toMatchObject({ method: 'POST', url: '/services/T0/B0/x' });
        await expect(sink({ type: 'webhook', urlEnv: 'HOOK_URL' }).send(message)).rejects.toThrow('HOOK_URL is not set on the server');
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

    it('takes the NUL bytes out of the message, which an environment variable cannot hold', async () => {
        const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-notify-'));
        closers.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
        const out = join(dir, 'out');

        await sink({ type: 'command', run: `printf '%s|%s' "$KANBAN_NOTIFY_MESSAGE" "$KANBAN_NOTIFY_TICKET" > ${out}` })
            .send({ ...message, message: 'a\u0000b $(id) `id`', ticket: 'DEV\u00001' });
        // and nothing in it is run by the shell
        expect(fs.readFileSync(out, 'utf8')).toBe('ab $(id) `id`|DEV1');
    });

    it('kills the command and whatever it started after the timeout', async () => {
        const started = Date.now();
        const error = await failure(sink({ type: 'command', run: 'sleep 30 & wait' }, {}, 500).send(message));

        expect(error.message).toBe('the command took longer than 0.5 s');
        expect(Date.now() - started).toBeLessThan(5_000);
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
