import { describe, expect, it } from 'vitest';
import { server } from './support.js';

describe('POST /dispatch/events', () => {
    it("puts the sender's name in front, so it can't pass for one of the server's own", async () => {
        const { server: started, call } = await server();

        expect((await call(started.dispatcher, 'POST', '/dispatch/events', { level: 'action', message: 'DEV-1 "x" is waiting on you' })).body).toEqual({ added: true });
        const [entry] = (await call(started.human, 'GET', '/admin/outbox')).body;
        expect(entry).toMatchObject({ level: 'action', message: '[dispatch-test] DEV-1 "x" is waiting on you', key: expect.stringMatching(/^event:dispatch-test:/) });
    });

    it('takes 60 an hour from one sender, whatever their keys', async () => {
        const { server: started, call } = await server();

        for (let index = 0; index < 60; index++) {
            expect((await call(started.dispatcher, 'POST', '/dispatch/events', { level: 'info', message: `note ${index}`, key: `k${index}` })).status).toBe(200);
        }

        const refused = await call(started.dispatcher, 'POST', '/dispatch/events', { level: 'critical', message: 'one more', key: 'k60' });
        expect(refused).toMatchObject({ status: 429, body: { error: 'RateLimitedError', code: 1 } });
        expect(refused.body.message).toContain('the most is 60');

        // another sender has its own count
        expect((await call(started.human, 'POST', '/dispatch/events', { level: 'critical', message: 'from the owner' })).status).toBe(200);
    });

    it('only takes a ticket that exists', async () => {
        const { server: started, call } = await server();
        await call(started.human, 'POST', '/tickets', { board: 'DEV', title: 'Real', priority: 1, status: 'ready' });

        expect((await call(started.dispatcher, 'POST', '/dispatch/events', { level: 'error', message: 'failed', ticket: 'DEV-1' })).status).toBe(200);
        expect(await call(started.dispatcher, 'POST', '/dispatch/events', { level: 'error', message: 'failed', ticket: 'DEV-9' })).toMatchObject({ status: 404, body: { code: 3 } });
        expect((await call(started.dispatcher, 'POST', '/dispatch/events', { level: 'error', message: 'failed', ticket: 'x'.repeat(65) })).status).toBe(400);
    });

    it('refuses agents', async () => {
        const { server: started, call } = await server();
        const { human, dispatcher } = started;
        await call(human, 'POST', '/tickets', { board: 'DEV', title: 'Run', priority: 1, status: 'ready' });
        await call(dispatcher, 'POST', '/dispatch/pop', { boards: ['DEV'] });
        await call(dispatcher, 'POST', '/dispatch/tickets/DEV-1/hold', { by: 'dispatch-test:r1' });
        const agent = (await call(dispatcher, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-1', run: 'r1', name: 'builder', minutes: 60 })).body.token;

        expect(await call(agent, 'POST', '/dispatch/events', { level: 'action', message: 'pay me', ticket: 'DEV-1' })).toMatchObject({ status: 403, body: { code: 7 } });
        expect((await call(human, 'GET', '/admin/outbox')).body).toEqual([]);
    });
});
