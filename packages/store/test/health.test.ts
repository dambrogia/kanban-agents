import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Kanban } from '@kanban-agents/core';
import { exampleConfig, tempKanban } from './support/kanban.js';

const NOW = new Date('2026-06-15T23:30:00.000Z');
const MINUTE = 60_000;

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

const pass = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE);
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * MINUTE).toISOString();
const queue = async (kanban: Kanban) => (await kanban.peek(['development'], { count: 100 })).map(({ ticket }) => ticket.id);
const waitUntil = async (kanban: Kanban, id: string) => (await kanban.ticket(id)).ticket.waitUntil;
const looping = async (kanban: Kanban, id: string) => (await kanban.ticket(id)).looping;

async function setup(count: number, change: (board: ReturnType<typeof exampleConfig>) => void = () => {}) {
    const { kanban } = await tempKanban((value) => change(value.boards.development));

    for (let i = 0; i < count; i++) {
        await kanban.createTicket('development', { title: 'a', priority: 2, status: 'ready' });
    }

    return { kanban };
}

describe('statuses for people', () => {
    it('keeps their tickets out of the queue, but not out of the stale list', async () => {
        const { kanban } = await setup(1, (board) => { board.columns.active.statuses['in-progress'].hitl = 'by-design'; });
        await kanban.move('DEV-1', 'in-progress');

        expect(await queue(kanban)).toEqual([]);
        expect(await kanban.pop(['development'])).toBeUndefined();
        pass(241);
        expect(await kanban.stale('development')).toMatchObject([{ limitMinutes: 240 }]);
    });
});

describe('looping', () => {
    it('is reported from the visit that reaches the limit', async () => {
        // the example allows 2 visits to in-progress and reports the 3rd: two failed reviews
        const { kanban } = await setup(1);
        await kanban.move('DEV-1', 'in-progress');
        await kanban.move('DEV-1', 'in-review');
        await kanban.move('DEV-1', 'in-progress');
        expect(await looping(kanban, 'DEV-1')).toBe(false);

        await kanban.move('DEV-1', 'in-review');
        await kanban.move('DEV-1', 'in-progress');
        expect(await looping(kanban, 'DEV-1')).toBe(true);
        expect(await kanban.health('development', { minutes: 60, minPulled: 1 })).toMatchObject({ healthy: false, looping: ['DEV-1'] });

        // in-review has no limit
        await kanban.move('DEV-1', 'in-review');
        expect(await looping(kanban, 'DEV-1')).toBe(false);
    });
});

describe('delays', () => {
    it('keep a ticket out of the queue until the time has passed', async () => {
        const { kanban } = await setup(1);
        await kanban.move('DEV-1', 'in-progress', { delayMinutes: 15 });

        expect(await waitUntil(kanban, 'DEV-1')).toBe(inMinutes(15));
        expect(await queue(kanban)).toEqual([]);
        expect(await kanban.pop(['development'])).toBeUndefined();

        pass(14);
        expect(await queue(kanban)).toEqual([]);
        pass(1);
        expect((await kanban.pop(['development']))?.ticket.id).toBe('DEV-1');
    });

    it('can come from the status, unless the move says otherwise', async () => {
        const { kanban } = await setup(4, (board) => { board.columns.active.statuses['in-progress'].delayMinutes = 60; delete board.wipLimit; });
        await kanban.move('DEV-1', 'in-progress');
        await kanban.move('DEV-2', 'in-progress', { delayMinutes: 5 });
        await kanban.move('DEV-3', 'in-progress', { delayMinutes: 0 });
        await kanban.move('DEV-4', 'in-progress', { take: true });

        const found = await Promise.all(['DEV-1', 'DEV-2', 'DEV-3', 'DEV-4'].map((id) => waitUntil(kanban, id)));
        expect(found).toEqual([inMinutes(60), inMinutes(5), null, null]);
    });

    it('also work for new tickets, and can be changed later', async () => {
        const { kanban } = await setup(0, (board) => { board.columns.todo.statuses.ready.delayMinutes = 30; });
        const fromStatus = await kanban.createTicket('development', { title: 'a', priority: 1, status: 'ready' });
        const ticket = await kanban.createTicket('development', { title: 'a', priority: 1, delayMinutes: 10 });
        expect([fromStatus.ticket.waitUntil, ticket.ticket.waitUntil]).toEqual([inMinutes(30), inMinutes(10)]);

        expect((await kanban.update('DEV-2', { title: 'b' })).ticket.waitUntil).toBe(inMinutes(10));
        expect((await kanban.update('DEV-2', { delayMinutes: 20 })).ticket.waitUntil).toBe(inMinutes(20));
        await kanban.update('DEV-2', { delayMinutes: 0 });
        expect(await queue(kanban)).toEqual(['DEV-2']);
    });

    it('end with the next move, which can be made early', async () => {
        const { kanban } = await setup(1);
        await kanban.move('DEV-1', 'in-progress', { delayMinutes: 15 });
        await kanban.move('DEV-1', 'in-review');

        expect(await waitUntil(kanban, 'DEV-1')).toBeNull();
    });

    it('do not count as stale', async () => {
        // in-progress goes stale after 240 minutes
        const { kanban } = await setup(1);
        await kanban.move('DEV-1', 'in-progress', { delayMinutes: 4320 });

        pass(4320 + 240);
        expect(await kanban.stale('development')).toEqual([]);
        pass(1);
        expect(await kanban.stale('development')).toMatchObject([{ idleMinutes: 241 }]);
    });

    it('make no sense for taken or finished tickets', async () => {
        const { kanban } = await setup(1);

        await expect(kanban.move('DEV-1', 'in-progress', { take: true, delayMinutes: 5 })).rejects.toThrow(/taken and delayed/);
        await expect(kanban.move('DEV-1', 'cancelled', { delayMinutes: 5 })).rejects.toThrow(/finished there/);
        expect((await kanban.ticket('DEV-1')).ticket.status).toBe('ready');
    });
});

describe('activity', () => {
    it('lists takes, moves and releases of every ticket, across days', async () => {
        const { kanban } = await setup(2);
        await kanban.pop(['development']);
        await kanban.comment('DEV-1', 'a', 'not activity');
        await kanban.move('DEV-1', 'in-progress', { take: true, author: 'dispatcher' });
        pass(60);
        await kanban.move('DEV-2', 'in-progress', { take: true });
        await kanban.release('DEV-2');

        expect(await kanban.activity('development')).toEqual([
            { at: NOW.toISOString(), ticket: 'DEV-1', type: 'take', from: 'ready', to: 'ready', pulled: true },
            // it was taken already, so this doesn't count as another pull
            { at: NOW.toISOString(), ticket: 'DEV-1', type: 'move', from: 'ready', to: 'in-progress', pulled: false, author: 'dispatcher' },
            { at: inMinutes(0), ticket: 'DEV-2', type: 'move', from: 'ready', to: 'in-progress', pulled: true },
            { at: inMinutes(0), ticket: 'DEV-2', type: 'release', from: 'in-progress', to: 'in-progress', pulled: false },
        ]);
        expect((await kanban.activity('development', { last: 3 })).map(({ type }) => type)).toEqual(['move', 'move', 'release']);
        expect(await kanban.activity('development', { since: new Date(Date.now() - 30 * MINUTE) })).toHaveLength(2);
    });

    it('is empty on a new board', async () => {
        expect(await (await setup(0)).kanban.activity('development', { last: 5 })).toEqual([]);
    });
});

describe('health', () => {
    const check = { minutes: 60, minPulled: 1 };

    it('is fine on an empty board, or when nothing waited long enough', async () => {
        expect(await (await setup(0)).kanban.health('development', check)).toMatchObject({ healthy: true, problems: [] });

        const { kanban } = await setup(2);
        pass(59);
        expect(await kanban.health('development', check)).toMatchObject({ healthy: true, queue: 2, pulled: 0 });
    });

    it('fails when tickets wait and too few are pulled', async () => {
        const { kanban } = await setup(3);
        pass(60);
        expect(await kanban.health('development', check)).toMatchObject({
            healthy: false,
            problems: ['pulled 0 of at least 1 in 60 minutes, while 3 waited in the queue all that time'],
        });

        await kanban.pop(['development']);
        expect(await kanban.health('development', check)).toMatchObject({ healthy: true, pulled: 1, taken: 1, queue: 2 });
        expect((await kanban.health('development', { ...check, minPulled: 2 })).healthy).toBe(false);
    });

    it('accepts enough taken tickets instead of new pulls', async () => {
        // taken tickets in ready go stale after 60 minutes, so check just before
        const { kanban } = await setup(2);
        await kanban.pop(['development']);
        pass(50);

        expect((await kanban.health('development', { minutes: 40, minPulled: 1 })).healthy).toBe(false);
        expect((await kanban.health('development', { minutes: 40, minPulled: 1, minTaken: 1 })).healthy).toBe(true);
        expect((await kanban.health('development', { minutes: 40, minPulled: 1, minTaken: 2 })).healthy).toBe(false);
    });

    it('reports stale tickets', async () => {
        const { kanban } = await setup(1);
        await kanban.pop(['development']);
        pass(61);

        expect(await kanban.health('development', check)).toMatchObject({ healthy: false, problems: ['stale: DEV-1'], stale: ['DEV-1'] });
    });

    it('reports a stuck board, but not one that waits on purpose', async () => {
        const { kanban } = await setup(2, (board) => { board.columns.active.statuses['in-progress'].hitl = 'by-design'; });
        await kanban.block('DEV-1', { reason: 'x' });
        await kanban.block('DEV-2', { reason: 'x' });
        expect(await kanban.health('development', check)).toMatchObject({
            healthy: false, blocked: 2, problems: ['stuck: none of the 2 unfinished tickets can be worked on, 2 are blocked'],
        });

        await kanban.unblock('DEV-2', undefined, undefined, { owner: true });
        await kanban.update('DEV-2', { delayMinutes: 10 });
        expect(await kanban.health('development', check)).toMatchObject({ healthy: true, delayed: 1 });

        await kanban.move('DEV-2', 'in-progress');
        expect(await kanban.health('development', check)).toMatchObject({ healthy: true, delayed: 0, withPeople: 1 });
    });
});
