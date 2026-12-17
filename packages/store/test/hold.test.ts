import { describe, expect, it } from 'vitest';
import { BlockedError, ConflictError, MoveError, WipLimitError, type Kanban } from '@kanban-agents/core';
import { tempKanban } from './support/kanban.js';

const queue = async (kanban: Kanban) => (await kanban.peek(['development'], { count: 100 })).map(({ ticket }) => ticket.id);
const types = async (kanban: Kanban, id: string) => (await kanban.log(id)).map(({ type }) => type);

async function held() {
    const { kanban } = await tempKanban();
    await kanban.createTicket('development', { title: 'a', priority: 1, status: 'ready' });
    await kanban.pop(['development']);
    await kanban.hold('DEV-1', 'run-1');

    return { kanban };
}

describe('holding a ticket', () => {
    it('needs it to be taken, and only one holder at a time', async () => {
        const { kanban } = await tempKanban();
        await kanban.createTicket('development', { title: 'a', priority: 1, status: 'ready' });

        await expect(kanban.hold('DEV-1', 'run-1')).rejects.toThrow('DEV-1 has to be taken before it can be held');
        await kanban.pop(['development']);
        await kanban.hold('DEV-1', 'run-1');
        await expect(kanban.hold('DEV-1', 'run-2')).rejects.toThrow(/already held by run-1/);
        expect((await kanban.ticket('DEV-1')).ticket.hold).toEqual({ by: 'run-1', at: expect.any(String), run: expect.any(String) });
    });

    it('keeps it out of the queue, and out of the hands of release', async () => {
        const { kanban } = await held();

        expect(await queue(kanban)).toEqual([]);
        await expect(kanban.release('DEV-1')).rejects.toThrow(ConflictError);
        await expect(kanban.release('DEV-1')).rejects.toThrow('DEV-1 is held by run-1. Use abort to end the hold');
    });

    it('records a move instead of making it, after the usual checks', async () => {
        const { kanban } = await held();

        await expect(kanban.move('DEV-1', 'done')).rejects.toThrow(MoveError);
        await kanban.move('DEV-1', 'in-progress', { comment: 'built', assignees: ['reviewer'] });
        await kanban.move('DEV-1', 'backlog');
        await kanban.move('DEV-1', 'in-progress', { comment: 'built', assignees: ['reviewer'] });

        const saved = await kanban.ticket('DEV-1');
        expect(saved.ticket).toMatchObject({
            status: 'ready',
            takenAt: expect.any(String),
            pendingMove: { to: 'in-progress', comment: 'built', assignees: ['reviewer'], at: expect.any(String) },
        });
        expect(await types(kanban, 'DEV-1')).toEqual(['create', 'take', 'hold', 'pending-move', 'pending-move', 'pending-move']);
        // only a real move counts as entering a status again
        expect(saved.visits).toBe(1);
        expect((await kanban.activity('development')).map(({ type }) => type)).toEqual(['take']);
    });

    it('also checks blockers when recording', async () => {
        const { kanban } = await held();
        await kanban.createTicket('development', { title: 'b', priority: 1 });
        await kanban.block('DEV-1', { ticket: 'DEV-2' });

        await expect(kanban.move('DEV-1', 'in-progress')).rejects.toThrow(BlockedError);
    });
});

describe('commit', () => {
    it('applies the recorded move and ends the hold', async () => {
        const { kanban } = await held();
        await kanban.move('DEV-1', 'in-progress', { comment: 'built', assignees: ['reviewer'] });
        await kanban.commit('DEV-1', undefined, 'dispatcher');

        expect((await kanban.ticket('DEV-1')).ticket).toMatchObject({
            status: 'in-progress', takenAt: null, hold: null, pendingMove: null, assignees: ['reviewer'],
        });
        expect((await kanban.log('DEV-1')).slice(-2)).toEqual([
            { type: 'commit', by: 'run-1', author: 'dispatcher', run: expect.any(String), at: expect.any(String) },
            { type: 'move', from: 'ready', to: 'in-progress', comment: 'built', author: 'dispatcher', run: expect.any(String), at: expect.any(String) },
        ]);
        expect((await kanban.activity('development')).at(-1)).toMatchObject({ type: 'move', from: 'ready', to: 'in-progress' });
        expect(await queue(kanban)).toEqual(['DEV-1']);
    });

    it('only ends the hold when nothing was moved', async () => {
        const { kanban } = await held();
        await kanban.commit('DEV-1');

        expect((await kanban.ticket('DEV-1')).ticket).toMatchObject({ status: 'ready', takenAt: expect.any(String), hold: null });
    });

    it('checks the move again, and changes nothing if it no longer fits', async () => {
        const { kanban } = await held();
        await kanban.move('DEV-1', 'in-progress');
        // the board fills up while the work is merged
        for (let i = 0; i < 3; i++) {
            const { ticket } = await kanban.createTicket('development', { title: 'b', priority: 1, status: 'ready' });
            await kanban.move(ticket.id, 'in-progress');
        }

        await expect(kanban.commit('DEV-1')).rejects.toThrow(WipLimitError);
        expect((await kanban.ticket('DEV-1')).ticket).toMatchObject({ status: 'ready', hold: { by: 'run-1' }, pendingMove: { to: 'in-progress' } });
    });

    it('fails on a ticket that is not held', async () => {
        const { kanban } = await tempKanban();
        await kanban.createTicket('development', { title: 'a', priority: 1 });

        await expect(kanban.commit('DEV-1')).rejects.toThrow('DEV-1 is not held');
        await expect(kanban.abort('DEV-1', 'x')).rejects.toThrow('DEV-1 is not held');
    });

    it('tells blocked tickets when the move finishes the ticket', async () => {
        const { kanban } = await held();
        await kanban.createTicket('development', { title: 'b', priority: 1 });
        await kanban.block('DEV-2', { ticket: 'DEV-1' });
        await kanban.move('DEV-1', 'cancelled');
        expect((await types(kanban, 'DEV-2')).at(-1)).toBe('block');

        await kanban.commit('DEV-1');
        expect((await kanban.log('DEV-2')).at(-1)).toMatchObject({ type: 'blocker-finished', ticket: 'DEV-1' });
    });
});

describe('abort', () => {
    it('discards the recorded move and puts the ticket back in the queue', async () => {
        const { kanban } = await held();
        await kanban.move('DEV-1', 'in-progress');
        await kanban.abort('DEV-1', 'tests failed', {}, 'dispatcher');

        expect((await kanban.ticket('DEV-1')).ticket).toMatchObject({ status: 'ready', takenAt: null, hold: null, pendingMove: null });
        expect((await kanban.log('DEV-1')).at(-1)).toEqual({
            type: 'abort', reason: 'tests failed', discarded: 'in-progress', by: 'run-1', author: 'dispatcher', run: expect.any(String), at: expect.any(String),
        });
        expect((await kanban.activity('development')).at(-1)).toMatchObject({ type: 'release', from: 'ready', to: 'ready' });
        expect(await queue(kanban)).toEqual(['DEV-1']);
    });
});

describe('heartbeat', () => {
    it('is logged with the status, and restarts the stale clock', async () => {
        const { kanban } = await held();
        const before = (await kanban.ticket('DEV-1')).ticket.updatedAt;
        await kanban.heartbeat('DEV-1', 'dispatcher');

        const saved = (await kanban.ticket('DEV-1')).ticket;
        expect((await kanban.log('DEV-1')).at(-1)).toEqual({ type: 'heartbeat', status: 'ready', author: 'dispatcher', at: saved.updatedAt });
        expect(saved.updatedAt >= before).toBe(true);
        expect(saved.version).toBeGreaterThan(1);
    });
});
