import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { server } from './support.js';

const START = new Date('2026-06-15T12:00:00.000Z');
const MINUTE = 60_000;

// only Date: the server and fetch keep their real timers
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: START }); });
afterEach(() => { vi.useRealTimers(); });

const at = (minutes: number) => {
    vi.setSystemTime(START.getTime() + minutes * MINUTE);
    return new Date();
};

type Received = { key: string; level: string; message: string; ticket?: string };

/** A webhook receiver. fail() makes it answer 500 until ok(). */
async function hook() {
    const received: Received[] = [];
    let failing = false;
    const http = createServer((request, response) => {
        let body = '';
        request.on('data', (chunk) => { body += chunk; });
        request.on('end', () => {
            if (failing) {
                response.writeHead(500).end();
                return;
            }

            received.push(JSON.parse(body));
            response.writeHead(204).end();
        });
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => new Promise<void>((resolve) => http.close(() => resolve())));

    return {
        url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
        received,
        keys: () => received.map((note) => note.key),
        fail: () => { failing = true; },
        ok: () => { failing = false; },
    };
}

const ALL_LEVELS = ['info', 'action', 'warn', 'error', 'critical'];

/** in-progress is where people decide, and a server that sends everything to the given sinks. */
async function setup(sinks: object[], change: (config: any) => void = () => {}) {
    return server((config) => {
        config.boards.development.columns.active.statuses['in-progress'].queued = false;
        config.notify = sinks;
        change(config);
    });
}

describe('notifications', () => {
    it('reach the sink once each: waiting, asks, stale, a silent dispatcher, and events', async () => {
        const sink = await hook();
        const { server: started, call } = await setup([{ type: 'webhook', name: 'hook', levels: ALL_LEVELS, url: sink.url }]);
        const { human, dispatcher } = started;

        // DEV-1 runs, and its agent's move arrives in in-progress, where the owner decides
        await call(human, 'POST', '/tickets', { board: 'DEV', title: 'Fix login', priority: 1, status: 'ready' });
        await call(dispatcher, 'POST', '/dispatch/pop', { boards: ['DEV'] });
        await call(dispatcher, 'POST', '/dispatch/tickets/DEV-1/hold', { by: 'dispatch-test:r1' });
        const agent = (await call(dispatcher, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-1', run: 'r1', name: 'builder', minutes: 60 })).body.token;
        expect((await call(agent, 'POST', '/tickets/DEV-1/move', { to: 'in-progress' })).status).toBe(200);
        const committed = (await call(dispatcher, 'POST', '/dispatch/tickets/DEV-1/commit', {})).body;

        // the agent creates a ticket and blocks it on the owner
        const created = (await call(human, 'POST', '/tickets', { board: 'DEV', title: 'Keys', priority: 2, status: 'ready' })).body;
        expect(created.id).toBe('DEV-2');
        await call(dispatcher, 'POST', '/dispatch/pop', { boards: ['DEV'] });
        const held = (await call(dispatcher, 'POST', '/dispatch/tickets/DEV-2/hold', { by: 'dispatch-test:r3' })).body;
        expect(held.hold).not.toBeNull();
        const second = (await call(dispatcher, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-2', run: 'r3', name: 'builder', minutes: 60 })).body.token;
        const blocked = (await call(second, 'POST', '/tickets/DEV-2/block', { reason: 'Owner: the Resend key' })).body;

        expect((await call(dispatcher, 'POST', '/dispatch/events', { level: 'error', message: 'DEV-1 failed twice', ticket: 'DEV-1' })).body).toEqual({ added: true });

        await started.runWorkers(at(1));

        // a day later DEV-1 is stale, and the dispatcher has been silent since its last call
        await started.runWorkers(at(60 * 26));
        await started.runWorkers(at(60 * 26 + 1));

        const byPrefix = (prefix: string) => sink.received.filter((note) => note.key.startsWith(prefix));
        expect(byPrefix('waiting:')).toEqual([{
            key: `waiting:DEV-1:in-progress:${committed.version}`, level: 'action', message: 'DEV-1 "Fix login" is waiting on you in In Progress',
            ticket: 'DEV-1', at: expect.any(String),
        }]);
        expect(byPrefix('asks:')).toEqual([expect.objectContaining({
            key: `asks:DEV-2:${blocked.version}`, level: 'action', message: 'DEV-2 "Keys" is waiting on you: Owner: the Resend key', ticket: 'DEV-2',
        })]);
        expect(byPrefix('event:')).toEqual([expect.objectContaining({ level: 'error', message: '[dispatch-test] DEV-1 failed twice', ticket: 'DEV-1' })]);
        expect(byPrefix('silent:')).toEqual([expect.objectContaining({ level: 'critical', message: expect.stringContaining('Dispatcher dispatch-test') })]);
        // DEV-1 waits on the owner in In Progress. DEV-2 is blocked, which is waiting on purpose, so never stale
        expect(byPrefix('stale:')).toEqual([expect.objectContaining({ level: 'warn', ticket: 'DEV-1' })]);
        // each once: the passes after the first one found nothing new to send
        expect(new Set(sink.keys()).size).toBe(sink.received.length);

        const sent = sink.received.length;
        await started.runWorkers(at(60 * 27));
        expect(sink.received.length).toBe(sent);
    });

    it('go to the sinks that take their level', async () => {
        const urgent = await hook();
        const everyday = await hook();
        const { server: started, call } = await setup([
            { type: 'webhook', name: 'urgent', levels: ['critical'], url: urgent.url },
            { type: 'webhook', name: 'everyday', levels: ['info', 'action'], url: everyday.url },
        ]);

        await call(started.dispatcher, 'POST', '/dispatch/events', { level: 'critical', message: 'down' });
        await call(started.dispatcher, 'POST', '/dispatch/events', { level: 'info', message: 'merged' });
        await call(started.dispatcher, 'POST', '/dispatch/events', { level: 'warn', message: 'nobody takes this' });
        await started.runWorkers(at(1));

        expect(urgent.received.map((note) => note.message)).toEqual(['[dispatch-test] down']);
        expect(everyday.received.map((note) => note.message)).toEqual(['[dispatch-test] merged']);

        const outbox = (await call(started.human, 'GET', '/admin/outbox')).body;
        // a level no sink takes is done at once, having reached nobody
        expect(outbox.find((entry: any) => entry.message === '[dispatch-test] nobody takes this')).toMatchObject({ delivered: [], lastError: null, doneAt: expect.any(String) });
    });

    it('retry a failing sink with a backoff, without sending to the others again', async () => {
        const good = await hook();
        const flaky = await hook();
        const { server: started, call } = await setup([
            { type: 'webhook', name: 'good', levels: ALL_LEVELS, url: good.url },
            { type: 'webhook', name: 'flaky', levels: ALL_LEVELS, url: flaky.url },
        ]);
        flaky.fail();

        await call(started.dispatcher, 'POST', '/dispatch/events', { level: 'error', message: 'a run failed' });
        await started.runWorkers(at(0));

        const [entry] = (await call(started.human, 'GET', '/admin/outbox')).body;
        expect(entry).toMatchObject({ delivered: ['good'], attempts: 1, lastError: expect.stringContaining('flaky'), doneAt: null });

        // not due yet: the first retry is a minute later
        flaky.ok();
        await started.runWorkers(at(0.5));
        expect(flaky.received).toEqual([]);

        await started.runWorkers(at(1.1));
        expect(flaky.received.map((note) => note.message)).toEqual(['[dispatch-test] a run failed']);
        expect(good.received).toHaveLength(1);

        const [done] = (await call(started.human, 'GET', '/admin/outbox')).body;
        expect(done).toMatchObject({ delivered: ['good', 'flaky'], attempts: 2, lastError: null, doneAt: expect.any(String) });
    });

    it('back off longer each time, and give up after a day', async () => {
        const broken = await hook();
        const { server: started, call } = await setup([{ type: 'webhook', name: 'broken', levels: ALL_LEVELS, url: broken.url }]);
        broken.fail();

        await call(started.dispatcher, 'POST', '/dispatch/events', { level: 'error', message: 'nobody hears this' });
        await started.runWorkers(at(0));
        await started.runWorkers(at(1));
        const [twice] = (await call(started.human, 'GET', '/admin/outbox')).body;
        expect(twice.attempts).toBe(2);
        // 1, then 2 minutes
        expect(Date.parse(twice.nextAttemptAt) - Date.parse(new Date().toISOString())).toBe(2 * MINUTE);

        await started.runWorkers(at(60 * 24 + 1));
        // the dispatcher has gone silent by now too, which is another entry
        const given = (await call(started.human, 'GET', '/admin/outbox')).body.find((entry: any) => entry.message === '[dispatch-test] nobody hears this');
        expect(given).toMatchObject({ attempts: 3, delivered: [], doneAt: expect.any(String), lastError: expect.stringContaining('broken') });

        // nothing is tried any more
        broken.ok();
        await started.runWorkers(at(60 * 25));
        expect(broken.received.map((note) => note.message)).not.toContain('[dispatch-test] nobody hears this');
    });

    it('send the same event at most once an hour', async () => {
        const sink = await hook();
        const { server: started, call } = await setup([{ type: 'webhook', name: 'hook', levels: ALL_LEVELS, url: sink.url }]);
        const event = { level: 'warn', message: 'disk almost full' };

        expect((await call(started.dispatcher, 'POST', '/dispatch/events', event)).body).toEqual({ added: true });
        expect((await call(started.dispatcher, 'POST', '/dispatch/events', event)).body).toEqual({ added: false });
        expect((await call(started.dispatcher, 'POST', '/dispatch/events', { ...event, key: 'disk' })).body).toEqual({ added: true });
        expect((await call(started.dispatcher, 'POST', '/dispatch/events', { ...event, key: 'disk' })).body).toEqual({ added: false });

        at(61);
        expect((await call(started.dispatcher, 'POST', '/dispatch/events', event)).body).toEqual({ added: true });
    });

    it('are done at once without any sinks', async () => {
        const { server: started, call } = await setup([]);

        await call(started.dispatcher, 'POST', '/dispatch/events', { level: 'critical', message: 'down' });
        await started.runWorkers(at(1));

        expect((await call(started.human, 'GET', '/admin/outbox')).body).toEqual([expect.objectContaining({ delivered: [], doneAt: expect.any(String) })]);
    });

    it('are pruned a week after they are done', async () => {
        const sink = await hook();
        const { server: started, call } = await setup([{ type: 'webhook', name: 'hook', levels: ALL_LEVELS, url: sink.url }]);

        await call(started.dispatcher, 'POST', '/dispatch/events', { level: 'info', message: 'old news' });
        await started.runWorkers(at(1));
        await started.runWorkers(at(60 * 24 * 6));
        expect((await call(started.human, 'GET', '/admin/outbox')).body.map((entry: any) => entry.message)).toContain('[dispatch-test] old news');

        await started.runWorkers(at(60 * 24 * 8));
        expect((await call(started.human, 'GET', '/admin/outbox')).body.map((entry: any) => entry.message)).not.toContain('[dispatch-test] old news');
    });
});

describe('the workers', () => {
    it('archive finished tickets once a day, with archiveDays', async () => {
        const { server: started, call } = await setup([], (config) => { config.watch = { archiveDays: 1 }; });
        await call(started.human, 'POST', '/tickets', { board: 'DEV', title: 'Old', priority: 1, status: 'ready' });
        await call(started.human, 'POST', '/tickets/DEV-1/move', { to: 'cancelled' });

        await started.runWorkers(at(60 * 12));
        expect((await call(started.human, 'GET', '/tickets/DEV-1')).body.archived).toBe(false);

        // the first pass already archived for today, but the ticket wasn't a day old then
        await started.runWorkers(at(60 * 36 + 1));
        expect((await call(started.human, 'GET', '/tickets/DEV-1')).body.archived).toBe(true);
    });

    it('leave tickets alone without archiveDays', async () => {
        const { server: started, call } = await setup([]);
        await call(started.human, 'POST', '/tickets', { board: 'DEV', title: 'Old', priority: 1, status: 'ready' });
        await call(started.human, 'POST', '/tickets/DEV-1/move', { to: 'cancelled' });

        await started.runWorkers(at(60 * 24 * 60));
        expect((await call(started.human, 'GET', '/tickets/DEV-1')).body.archived).toBe(false);
    });

    it('record when a dispatcher last called, and report it silent only once', async () => {
        const sink = await hook();
        const { server: started, call } = await setup([{ type: 'webhook', name: 'hook', levels: ['critical'], url: sink.url }]);

        await call(started.dispatcher, 'GET', '/boards');
        const seen = (await call(started.human, 'GET', '/admin/tokens')).body.find((token: any) => token.name === 'dispatch-test').lastSeenAt;
        expect(seen).toBe(START.toISOString());

        await started.runWorkers(at(10));
        expect(sink.received).toEqual([]);

        await started.runWorkers(at(16));
        await started.runWorkers(at(120));
        expect(sink.received.map((note) => note.level)).toEqual(['critical']);

        // it calls again, then goes silent again: a new report
        await call(started.dispatcher, 'GET', '/boards');
        await started.runWorkers(at(140));
        expect(sink.received).toHaveLength(2);
    });

    it('do nothing before a config is applied', async () => {
        const { startTestServer } = await import('../src/testing.js');
        const bare = await startTestServer();
        onTestFinished(() => bare.close());

        await expect(bare.runWorkers(at(1))).resolves.toBeUndefined();
    });
});
