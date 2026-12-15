import * as fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Notification } from '@kanban-agents/core';
import { SqliteStorage } from '@kanban-agents/store';
import { createApp, createToken, Workers } from '../src/index.js';
import { exampleConfig, server } from './support.js';

const START = new Date('2026-06-15T12:00:00.000Z');
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

// only Date: the sinks and fetch keep their real timers
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: START }); });
afterEach(() => { vi.useRealTimers(); });

const at = (ms: number) => {
    vi.setSystemTime(START.getTime() + ms);
    return new Date();
};

type Received = { key: string; level: string; message: string };

/** A webhook receiver that answers status after delayMs. */
async function hook({ status = 204, delayMs = 0, body = '' }: { status?: number; delayMs?: number; body?: string } = {}) {
    const received: Received[] = [];
    const http = createServer((request, response) => {
        let data = '';
        request.on('data', (chunk) => { data += chunk; });
        request.on('end', () => {
            received.push(JSON.parse(data || '{}'));
            setTimeout(() => response.writeHead(status, { 'Content-Type': 'application/json' }).end(body), delayMs);
        });
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => new Promise<void>((resolve) => http.close(() => resolve())));

    return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, received };
}

/** A store with the config applied, and Workers on it that aren't started: run() does a pass. */
async function direct(sinks: object[], { change = () => {}, timeoutMs, env = {} }: { change?: (config: any) => void; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}) {
    const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-workers-'));
    const storage = new SqliteStorage(join(dir, 'kanban.db'));
    const config = exampleConfig();
    config.notify = sinks;
    change(config);
    await storage.transaction((tx) => tx.configs.add(config, 'human', new Date().toISOString()));

    const workersOf = () => new Workers(createApp(storage).context, env, { timeoutMs });
    const workers = workersOf();
    onTestFinished(async () => {
        await workers.stop();
        await storage.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const add = (notification: Partial<Notification> = {}) => storage.transaction((tx) => tx.outbox.add({
        key: `test:${Math.random()}`, level: 'error', message: 'a run failed', ...notification,
    }, new Date().toISOString()));
    const outbox = () => storage.transaction((tx) => tx.outbox.list(100));

    return { storage, workers, workersOf, add, outbox };
}

const ALL_LEVELS = ['info', 'action', 'warn', 'error', 'critical'];

describe('a command sink', () => {
    it('is stopped with whatever it started, without holding up the pass or stop()', async () => {
        const { workers, add, outbox } = await direct([{ type: 'command', name: 'phone', levels: ALL_LEVELS, run: 'sleep 30 & wait' }], { timeoutMs: 300 });
        await add();

        const started = Date.now();
        vi.useRealTimers();
        const real = Date.now();
        await workers.run(new Date(started));
        await workers.stop();

        expect(Date.now() - real).toBeLessThan(5_000);
        expect((await outbox())[0]).toMatchObject({ delivered: [], lastError: 'phone: the command took longer than 0.3 s', doneAt: null });
    });
});

describe('once notifications', () => {
    it("aren't sent again after the weekly prune, while their cause lasts, but remind after 90 days", async () => {
        const sink = await hook();
        const { server: started, call } = await server((config) => {
            config.notify = [{ type: 'webhook', name: 'hook', levels: ALL_LEVELS, url: sink.url }];
        });

        // stale after a day in ready, and a dispatcher that called once
        await call(started.human, 'POST', '/tickets', { board: 'DEV', title: 'Forgotten', priority: 1, status: 'ready' });
        await call(started.dispatcher, 'GET', '/boards');

        for (const time of [26 * 60 * MINUTE, 8 * DAY, 16 * DAY, 30 * DAY]) {
            await started.runWorkers(at(time));
        }

        const kinds = () => sink.received.map((note) => note.key.split(':')[0]).sort();
        expect(kinds()).toEqual(['silent', 'stale']);

        // kept 90 days after they were done, then sent once more, as a reminder
        await started.runWorkers(at(92 * DAY));
        await started.runWorkers(at(92 * DAY + MINUTE));
        expect(kinds()).toEqual(['silent', 'silent', 'stale', 'stale']);
    });
});

describe('several workers on one store', () => {
    it('send each notification once, even when their passes overlap', async () => {
        const slow = await hook({ delayMs: 300 });
        const { workers, workersOf, add } = await direct([{ type: 'webhook', name: 'slow', levels: ALL_LEVELS, url: slow.url }]);
        const other = workersOf();
        onTestFinished(() => other.stop());

        for (let index = 0; index < 3; index++) {
            await add({ message: `note ${index}` });
        }

        await Promise.all([workers.run(at(0)), other.run(at(0))]);
        expect(slow.received.map((note) => note.message).sort()).toEqual(['note 0', 'note 1', 'note 2']);
    });

    it('leave an entry a crashed sender claimed until its lease is over, then send it', async () => {
        const sink = await hook();
        const { storage, workers, add } = await direct([{ type: 'webhook', name: 'hook', levels: ALL_LEVELS, url: sink.url }]);
        await add();

        // claimed by a process that stopped before it sent or recorded anything
        await storage.transaction((tx) => tx.outbox.claim(new Date().toISOString(), 10, new Date(Date.now() + 5 * MINUTE).toISOString()));

        await workers.run(at(4 * MINUTE));
        expect(sink.received).toEqual([]);
        await workers.run(at(5 * MINUTE));
        expect(sink.received).toHaveLength(1);
    });
});

describe('sinks that refuse', () => {
    it('are not tried again when they refuse for good, while the others still get it', async () => {
        const good = await hook();
        const refusing = await hook({ status: 400 });
        const { workers, add, outbox } = await direct([
            { type: 'webhook', name: 'good', levels: ALL_LEVELS, url: good.url },
            { type: 'webhook', name: 'refusing', levels: ALL_LEVELS, url: refusing.url },
        ]);
        await add();

        await workers.run(at(0));
        expect((await outbox())[0]).toMatchObject({
            delivered: ['good'], failed: ['refusing'], doneAt: expect.any(String), lastError: 'refusing: the webhook answered 400',
        });

        await workers.run(at(2 * MINUTE));
        await workers.run(at(60 * MINUTE));
        expect(refusing.received).toHaveLength(1);
        expect(good.received).toHaveLength(1);
    });

    it('wait as long as Telegram asks to', async () => {
        const telegram = await hook({ status: 429, body: '{"ok":false,"description":"Too Many Requests","parameters":{"retry_after":600}}' });
        const { workers, add, outbox } = await direct([{
            type: 'telegram', name: 'phone', levels: ALL_LEVELS, botTokenEnv: 'BOT', chatIdEnv: 'CHAT', apiUrl: telegram.url,
        }], { env: { BOT: 'token', CHAT: '1' } });
        await add();

        const now = at(0);
        await workers.run(now);

        const [entry] = await outbox();
        expect(entry).toMatchObject({ failed: [], doneAt: null, lastError: 'phone: Telegram answered 429: Too Many Requests' });
        expect(Date.parse(entry!.nextAttemptAt) - now.getTime()).toBe(600_000);
    });
});

describe('sinks', () => {
    it('are sent to at the same time, so a slow one holds up no other', async () => {
        const first = await hook({ delayMs: 1_000 });
        const second = await hook({ delayMs: 1_000 });
        const { workers, add, outbox } = await direct([
            { type: 'webhook', name: 'first', levels: ALL_LEVELS, url: first.url },
            { type: 'webhook', name: 'second', levels: ALL_LEVELS, url: second.url },
        ]);
        await add();

        vi.useRealTimers();
        const started = Date.now();
        await workers.run();

        // one after the other would take 2 s
        expect(Date.now() - started).toBeLessThan(1_800);
        expect((await outbox())[0]).toMatchObject({ delivered: ['first', 'second'] });
    });
});

describe('dispatchers', () => {
    it('count as silent from when this server started at the earliest', async () => {
        const sink = await hook();
        const { storage, outbox } = await direct([{ type: 'webhook', name: 'hook', levels: ['critical'], url: sink.url }]);
        const token = await createToken(storage, { name: 'dispatch-dev', role: 'dispatcher' });
        // last seen two hours before this server started, which was down in between
        await storage.transaction((tx) => tx.tokens.seen(token.id, new Date(START.getTime() - 120 * MINUTE).toISOString()));
        const workers = new Workers(createApp(storage).context, {});
        onTestFinished(() => workers.stop());

        await workers.run(at(14 * MINUTE));
        expect(await outbox()).toEqual([]);

        await workers.run(at(15 * MINUTE));
        expect(sink.received.map((note) => note.key)).toEqual([expect.stringMatching(/^silent:/)]);
    });

    it('are reported once when their token is about to expire, and once when it has', async () => {
        const sink = await hook();
        const { storage, workers } = await direct([{ type: 'webhook', name: 'hook', levels: ALL_LEVELS, url: sink.url }],
            { change: (config) => { config.watch = { dispatcherSilentMinutes: 60 * 24 * 30 }; } });
        // expires in five days, and calls every day until then
        const token = await createToken(storage, { name: 'dispatch-dev', role: 'dispatcher', minutes: 5 * 24 * 60 });
        const call = (time: number) => storage.transaction((tx) => tx.tokens.seen(token.id, new Date(START.getTime() + time).toISOString()));

        await call(0);
        await workers.run(at(DAY));
        expect(sink.received).toEqual([]);

        await call(2 * DAY + MINUTE);
        await workers.run(at(2 * DAY + MINUTE));
        await workers.run(at(3 * DAY));
        expect(sink.received.map((note) => [note.key.split(':')[0], note.level])).toEqual([['expiring', 'warn']]);

        await call(4 * DAY);
        await workers.run(at(5 * DAY + MINUTE));
        await workers.run(at(6 * DAY));
        expect(sink.received.map((note) => [note.key.split(':')[0], note.level])).toEqual([['expiring', 'warn'], ['expired', 'critical']]);
        expect(sink.received[1]!.message).toContain("Dispatcher dispatch-dev's token expired");
    });
});

describe('a step that fails', () => {
    it("doesn't stop delivery, and an archive that failed is tried again on the next pass", async () => {
        const sink = await hook();
        const { workers, add } = await direct([{ type: 'webhook', name: 'hook', levels: ALL_LEVELS, url: sink.url }],
            { change: (config) => { config.watch = { archiveDays: 30 }; } });
        const archive = vi.spyOn(Workers.prototype as unknown as { archive: () => Promise<void> }, 'archive')
            .mockRejectedValueOnce(new Error('disk full'));
        onTestFinished(() => archive.mockRestore());
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        onTestFinished(() => logged.mockRestore());
        await add();

        await workers.run(at(0));
        expect(sink.received).toHaveLength(1);
        expect(logged).toHaveBeenCalledWith('kanban-server workers, archive:', expect.objectContaining({ message: 'disk full' }));

        await workers.run(at(MINUTE));
        expect(archive).toHaveBeenCalledTimes(2);
    });

    it('sets the day of the archive only once it worked', async () => {
        const { storage, workers } = await direct([], { change: (config) => { config.watch = { archiveDays: 1 }; } });
        const kanban = await createApp(storage).context.current();
        await kanban.createTicket('development', { title: 'Old', priority: 1, status: 'ready' });
        await kanban.move('DEV-1', 'cancelled');

        const real = (Workers.prototype as unknown as { archive: (...args: unknown[]) => Promise<void> }).archive;
        let failNext = true;
        const archive = vi.spyOn(Workers.prototype as unknown as { archive: (...args: unknown[]) => Promise<void> }, 'archive')
            .mockImplementation(async function (this: unknown, ...args: unknown[]) {
                if (failNext) {
                    failNext = false;
                    throw new Error('disk full');
                }

                return real.apply(this, args);
            });
        onTestFinished(() => archive.mockRestore());
        vi.spyOn(console, 'error').mockImplementation(() => {});

        await workers.run(at(DAY + MINUTE));
        expect((await kanban.ticket('DEV-1')).ticket.archivedAt).toBeNull();

        // within the same day: tried again, as the first didn't work
        await workers.run(at(DAY + 2 * MINUTE));
        expect((await kanban.ticket('DEV-1')).ticket.archivedAt).not.toBeNull();
    });
});
