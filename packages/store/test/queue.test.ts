import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlockedError, ConflictError, NotFoundError, WipLimitError, type Kanban, type TicketMeta, type TicketView } from '@kanban-agents/core';
import { exampleConfig, tempKanban } from './support/kanban.js';

const NOW = new Date('2026-06-15T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// only fake Date, so sqlite's busy timeout still runs on real time
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

const ids = (tickets: (TicketMeta | TicketView<TicketMeta>)[]) => tickets.map((ticket) => 'ticket' in ticket ? ticket.ticket.id : ticket.id);
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

async function setup(count: number, change: (board: ReturnType<typeof exampleConfig>['boards']['development']) => void = () => {}) {
    const { kanban } = await tempKanban((value) => change(value.boards.development));

    for (let i = 0; i < count; i++) {
        await kanban.createTicket('development', { title: 'a', priority: 2, status: 'ready' });
    }

    return kanban;
}

const queue = async (kanban: Kanban, statuses?: string[]) => ids(await kanban.peek(['development'], { statuses, count: Infinity }));
const get = async (kanban: Kanban, id: string) => (await kanban.ticket(id)).ticket;
const finish = (kanban: Kanban, id: string, status = 'cancelled', comment?: string) => kanban.move(id, status, { comment });

describe('queue', () => {
    it('goes by priority, then closest to done, then oldest', async () => {
        const kanban = await setup(4);
        await kanban.move('DEV-3', 'in-progress');
        await kanban.update('DEV-4', { priority: 1 });

        expect(await queue(kanban)).toEqual(['DEV-4', 'DEV-3', 'DEV-1', 'DEV-2']);
    });

    it('skips finished, taken and blocked tickets', async () => {
        const kanban = await setup(4);
        await finish(kanban, 'DEV-1');
        expect((await kanban.pop(['development']))?.ticket.id).toBe('DEV-2');
        await kanban.block('DEV-3', { reason: 'waiting on the owner' });

        expect(await queue(kanban)).toEqual(['DEV-4']);
    });

    it('can be limited to some statuses', async () => {
        const kanban = await setup(2);
        await kanban.move('DEV-1', 'in-progress');

        expect(await queue(kanban, ['ready'])).toEqual(['DEV-2']);
        await expect(queue(kanban, ['nope'])).rejects.toThrow(NotFoundError);
    });

    it('pops each ticket once, without moving it', async () => {
        const kanban = await setup(2);

        expect((await kanban.pop(['development']))?.ticket.id).toBe('DEV-1');
        expect((await kanban.pop(['development']))?.ticket.id).toBe('DEV-2');
        expect(await kanban.pop(['development'])).toBeUndefined();
        expect(await get(kanban, 'DEV-1')).toMatchObject({ status: 'ready', takenAt: NOW.toISOString() });
        expect((await kanban.log('DEV-1')).at(-1)).toEqual({ type: 'take', at: NOW.toISOString() });
    });

    it('offers a ticket again once it is moved or released', async () => {
        const kanban = await setup(2);
        await kanban.pop(['development']);
        await kanban.pop(['development']);
        await kanban.move('DEV-1', 'in-progress');
        await kanban.release('DEV-2', 'dispatcher');

        expect(await queue(kanban)).toEqual(['DEV-1', 'DEV-2']);
        await expect(kanban.release('DEV-1')).rejects.toThrow('not taken');
    });

    it('keeps a ticket out of the queue when it is moved and taken at once', async () => {
        const kanban = await setup(1);
        await kanban.pop(['development']);
        await kanban.move('DEV-1', 'in-progress', { take: true });
        expect(await queue(kanban)).toEqual([]);

        await kanban.move('DEV-1', 'in-review');
        expect(await queue(kanban)).toEqual(['DEV-1']);
    });

    it('only pops while fewer tickets than the limit are taken', async () => {
        const kanban = await setup(3);
        const pop = async (statuses: string[], maxTaken: number) => (await kanban.pop(['development'], { statuses, maxTaken }))?.ticket.id;

        expect(await pop([], 1)).toBe('DEV-1');
        expect(await pop([], 1)).toBeUndefined();
        expect(await pop([], 2)).toBe('DEV-2');

        // the limit counts every taken ticket on the board, also in statuses it didn't ask for
        expect(await pop(['ready'], 2)).toBeUndefined();

        // moved without --take, so it is free again, and closest to done
        await kanban.move('DEV-1', 'in-progress');
        expect(await pop([], 2)).toBe('DEV-1');
    });

    it('fails a move from a status the ticket has already left', async () => {
        const kanban = await setup(1);
        await kanban.move('DEV-1', 'in-progress');

        await expect(kanban.move('DEV-1', 'in-review', { from: 'ready' })).rejects.toThrow(ConflictError);
        expect((await get(kanban, 'DEV-1')).status).toBe('in-progress');
    });
});

describe('assignees', () => {
    it('are set by a move and cleared by the next one', async () => {
        const kanban = await setup(1);
        await kanban.move('DEV-1', 'in-progress', { assignees: ['builder', 'product-growth'] });
        expect((await get(kanban, 'DEV-1')).assignees).toEqual(['builder', 'product-growth']);

        await kanban.move('DEV-1', 'in-review');
        expect((await get(kanban, 'DEV-1')).assignees).toEqual([]);
        await expect(kanban.update('DEV-1', { assignees: ['Not A Name'] })).rejects.toThrow(/assignees/);
    });
});

describe('visits', () => {
    it('counts how often the ticket entered its current status', async () => {
        const kanban = await setup(1);
        const visits = async () => (await kanban.ticket('DEV-1')).visits;
        expect(await visits()).toBe(1);

        await kanban.move('DEV-1', 'in-progress');
        await kanban.move('DEV-1', 'in-review');
        await kanban.move('DEV-1', 'in-progress');
        expect(await visits()).toBe(2);

        await kanban.move('DEV-1', 'ready');
        expect(await visits()).toBe(2);
    });
});

describe('blocking', () => {
    it('only lets a blocked ticket move to the end column', async () => {
        const kanban = await setup(2);
        await kanban.block('DEV-1', { ticket: 'DEV-2', reason: 'needs the API' });

        expect((await kanban.ticket('DEV-1')).edges).toEqual({ cancelled: 'No longer needed' });
        await expect(kanban.move('DEV-1', 'in-progress')).rejects.toThrow(BlockedError);
        await expect(kanban.move('DEV-1', 'in-progress')).rejects.toThrow('DEV-1 is blocked by DEV-2');
        expect(ids(await kanban.blocked('development'))).toEqual(['DEV-1']);

        await kanban.move('DEV-1', 'cancelled');
        expect(await kanban.blocked('development')).toEqual([]);
    });

    it('ends when every blocker is finished, and passes on why', async () => {
        const kanban = await setup(3);
        await kanban.block('DEV-1', { ticket: 'DEV-2' });
        await kanban.block('DEV-1', { ticket: 'DEV-3' });

        await finish(kanban, 'DEV-2', 'cancelled', 'API was discontinued');
        expect((await kanban.ticket('DEV-1')).blocked).toBe(true);

        await finish(kanban, 'DEV-3');
        const view = await kanban.ticket('DEV-1');
        expect(view.blocked).toBe(false);
        expect(view.blockers).toMatchObject([
            { ticket: 'DEV-2', status: 'cancelled', blocking: false },
            { ticket: 'DEV-3', status: 'cancelled', blocking: false },
        ]);
        expect(await kanban.log('DEV-1')).toContainEqual({
            type: 'blocker-finished', ticket: 'DEV-2', status: 'cancelled', comment: 'API was discontinued', at: NOW.toISOString(),
        });
    });

    it('can be removed early, per ticket or for everything that is not a ticket', async () => {
        const kanban = await setup(2);
        await kanban.block('DEV-1', { ticket: 'DEV-2' });
        await kanban.block('DEV-1', { reason: 'waiting on the owner' });

        await kanban.unblock('DEV-1', undefined, undefined, { owner: true });
        expect((await kanban.ticket('DEV-1')).blockers).toMatchObject([{ ticket: 'DEV-2' }]);
        await expect(kanban.unblock('DEV-1', undefined, undefined, { owner: true })).rejects.toThrow(NotFoundError);

        await kanban.unblock('DEV-1', 'DEV-2');
        expect((await kanban.ticket('DEV-1')).blocked).toBe(false);
    });

    it('replaces the reason when blocked by the same ticket again', async () => {
        const kanban = await setup(2);
        await kanban.block('DEV-1', { ticket: 'DEV-2', reason: 'old' });
        await kanban.block('DEV-1', { ticket: 'DEV-2', reason: 'new' });

        expect((await kanban.ticket('DEV-1')).blockers).toMatchObject([{ ticket: 'DEV-2', reason: 'new' }]);
    });

    it('rejects loops, and blockers that make no sense', async () => {
        const kanban = await setup(4);
        await kanban.block('DEV-1', { ticket: 'DEV-2' });
        await kanban.block('DEV-2', { ticket: 'DEV-3' });
        await finish(kanban, 'DEV-4');

        await expect(kanban.block('DEV-3', { ticket: 'DEV-1' })).rejects.toThrow(/waiting on DEV-3 itself/);
        await expect(kanban.block('DEV-1', { ticket: 'DEV-1' })).rejects.toThrow(/waiting on DEV-1 itself/);
        await expect(kanban.block('DEV-1', { ticket: 'DEV-99' })).rejects.toThrow(NotFoundError);
        await expect(kanban.block('DEV-1', { ticket: 'DEV-4' })).rejects.toThrow('DEV-4 is already cancelled');
        await expect(kanban.block('DEV-4', { reason: 'x' })).rejects.toThrow('DEV-4 is already cancelled');
        await expect(kanban.block('DEV-1', {})).rejects.toThrow('needs a ticket or a reason');
    });

    it('works across boards', async () => {
        const { kanban } = await tempKanban((value) => {
            value.boards.support = { ...value.boards.development, id: 'support', prefix: 'SUP' };
        });
        await kanban.createTicket('DEV', { title: 'a', priority: 1 });
        await kanban.createTicket('support', { title: 'b', priority: 1 });

        await kanban.block('DEV-1', { ticket: 'SUP-1' });
        expect((await kanban.ticket('DEV-1')).blocked).toBe(true);
        await expect(kanban.block('SUP-1', { ticket: 'DEV-1' })).rejects.toThrow(/itself/);

        await finish(kanban, 'SUP-1');
        expect((await kanban.ticket('DEV-1')).blocked).toBe(false);
        expect((await kanban.log('DEV-1')).at(-1)).toMatchObject({ type: 'blocker-finished', ticket: 'SUP-1' });
    });
});

describe('stale', () => {
    // in ready, waiting tickets go stale after 24 hours and taken ones after 1; in in-progress after 4 and 2
    const stale = async (kanban: Kanban) => ids((await kanban.stale('development')).map(({ ticket }) => ticket));

    it('goes by the limit of each status, longest idle first', async () => {
        const kanban = await setup(3);
        await kanban.move('DEV-3', 'in-progress');
        await finish(kanban, 'DEV-1');

        pass(5 * HOUR);
        expect(await stale(kanban)).toEqual(['DEV-3']);

        await kanban.comment('DEV-3', 'builder', 'still going');
        pass(20 * HOUR);
        expect(await stale(kanban)).toEqual(['DEV-2', 'DEV-3']);
    });

    it('starts counting again when a ticket is popped, by the limit for taken tickets', async () => {
        const kanban = await setup(1);
        pass(23 * HOUR);
        await kanban.pop(['development']);
        pass(HOUR);
        expect(await stale(kanban)).toEqual([]);

        pass(60_000);
        expect(await kanban.stale('development')).toMatchObject([{ idleMinutes: 61, limitMinutes: 60 }]);
    });

    it('has a limit for taken tickets per status', async () => {
        const kanban = await setup(2);
        await kanban.move('DEV-2', 'in-progress', { take: true });
        expect((await kanban.pop(['development']))?.ticket.id).toBe('DEV-1');

        pass(61 * 60_000);
        expect(await stale(kanban)).toEqual(['DEV-1']);

        pass(60 * 60_000);
        expect((await stale(kanban)).sort()).toEqual(['DEV-1', 'DEV-2']);
    });

    it('finds taken tickets even in a status that never goes stale', async () => {
        const kanban = await setup(0);
        await kanban.createTicket('development', { title: 'a', priority: 1, status: 'backlog' });
        await kanban.pop(['development']);
        await kanban.createTicket('development', { title: 'b', priority: 1, status: 'backlog' });
        pass(100 * HOUR);

        expect(await stale(kanban)).toEqual(['DEV-1']);
    });

    it('does not count time spent blocked', async () => {
        const kanban = await setup(2);
        await kanban.block('DEV-1', { ticket: 'DEV-2' });
        pass(100 * HOUR);
        expect(await stale(kanban)).toEqual(['DEV-2']);

        await finish(kanban, 'DEV-2');
        expect(await stale(kanban)).toEqual([]);
    });
});

describe('WIP limit', () => {
    // the board allows 3 unfinished tickets
    async function full(change: (board: ReturnType<typeof exampleConfig>['boards']['development']) => void = () => {}) {
        const kanban = await setup(5, change);

        for (const id of ['DEV-1', 'DEV-2', 'DEV-3']) {
            await kanban.move(id, 'in-progress');
        }

        return kanban;
    }

    const wip = (kanban: Kanban) => kanban.wip('development');

    it('stops new tickets from starting until one is finished', async () => {
        const kanban = await full();

        await expect(kanban.move('DEV-4', 'in-progress')).rejects.toThrow(WipLimitError);
        await expect(kanban.move('DEV-4', 'in-progress')).rejects.toThrow("DEV-4 can't start yet: board development is at its limit of 3 unfinished tickets");
        const view = await kanban.ticket('DEV-4');
        expect(Object.keys(view.edges)).toEqual(['backlog', 'cancelled']);
        expect(view.fullEdges).toEqual(['in-progress']);

        await kanban.move('DEV-1', 'in-review');
        await expect(kanban.move('DEV-4', 'in-progress')).rejects.toThrow(WipLimitError);

        await kanban.move('DEV-1', 'done');
        await kanban.move('DEV-4', 'in-progress');
        expect(await wip(kanban)).toBe(3);
    });

    it('never stops a ticket that was started, forward or back', async () => {
        const kanban = await full();

        await kanban.move('DEV-1', 'in-review');
        await kanban.move('DEV-1', 'in-progress');
        await kanban.move('DEV-1', 'in-review');
        await kanban.move('DEV-1', 'done');
        expect((await get(kanban, 'DEV-1')).status).toBe('done');
    });

    it('does not count columns that opt out', async () => {
        const kanban = await full((board) => { board.columns.review.countsTowardWip = false; });
        await kanban.move('DEV-1', 'in-review');
        expect(await wip(kanban)).toBe(2);

        // going back is still allowed, even though that puts the board over its limit
        await kanban.move('DEV-4', 'in-progress');
        await kanban.move('DEV-1', 'in-progress');
        expect(await wip(kanban)).toBe(4);
    });

    it('only keeps new work out of the queue', async () => {
        const kanban = await full();
        await kanban.createTicket('development', { title: 'a', priority: 9, status: 'backlog' });

        // ready has nowhere to go, but backlog can still move to ready
        expect(await queue(kanban)).toEqual(['DEV-1', 'DEV-2', 'DEV-3', 'DEV-6']);

        await kanban.move('DEV-1', 'cancelled');
        expect(await queue(kanban)).toContain('DEV-4');
    });

    it('lets a ticket start if started work is waiting on it', async () => {
        const kanban = await full();
        await kanban.block('DEV-1', { ticket: 'DEV-4' });

        expect(await queue(kanban)).toEqual(['DEV-2', 'DEV-3', 'DEV-4']);
        expect((await kanban.ticket('DEV-4')).fullEdges).toEqual([]);
        await expect(kanban.move('DEV-5', 'in-progress')).rejects.toThrow(WipLimitError);

        await kanban.move('DEV-4', 'in-progress');
        expect(await wip(kanban)).toBe(4);
    });

    it('lets it start through other blockers too, but only while they matter', async () => {
        const kanban = await full();
        await kanban.block('DEV-1', { ticket: 'DEV-4' });
        await kanban.block('DEV-4', { ticket: 'DEV-5' });
        expect(await queue(kanban)).toEqual(['DEV-2', 'DEV-3', 'DEV-5']);

        // nothing started waits on either of them any more
        await kanban.unblock('DEV-1', 'DEV-4');
        expect(await queue(kanban)).toEqual(['DEV-1', 'DEV-2', 'DEV-3']);
        await expect(kanban.move('DEV-5', 'in-progress')).rejects.toThrow(WipLimitError);
    });

    it('is optional', async () => {
        const kanban = await full((board) => { delete board.wipLimit; });
        await kanban.move('DEV-4', 'in-progress');

        expect(await wip(kanban)).toBe(4);
    });
});

describe('archive', () => {
    const archive = async (kanban: Kanban) => ids(await kanban.archive(['development'], 30));
    const inColumns = async (kanban: Kanban) => (await kanban.columns('development')).flatMap(({ tickets }) => ids(tickets));

    it('archives finished tickets once they had no activity for long enough', async () => {
        const kanban = await setup(3);
        await finish(kanban, 'DEV-1');
        pass(DAY);
        await finish(kanban, 'DEV-2');
        pass(29 * DAY);

        // DEV-1 is exactly 30 days old, DEV-2 29, and DEV-3 isn't finished
        expect(await archive(kanban)).toEqual(['DEV-1']);
        expect(await get(kanban, 'DEV-1')).toMatchObject({ archivedAt: new Date(NOW.getTime() + 30 * DAY).toISOString() });
        expect(await inColumns(kanban)).toEqual(['DEV-3', 'DEV-2']);
        expect(await archive(kanban)).toEqual([]);
    });

    it('archives every board when none is given', async () => {
        const { kanban } = await tempKanban((value) => {
            value.boards.support = { ...value.boards.development, id: 'support', prefix: 'SUP' };
        });
        await kanban.createTicket('DEV', { title: 'a', priority: 1 });
        await kanban.createTicket('SUP', { title: 'a', priority: 1 });
        await finish(kanban, 'DEV-1');
        await finish(kanban, 'SUP-1');
        pass(30 * DAY);

        expect(ids(await kanban.archive(undefined, 30)).sort()).toEqual(['DEV-1', 'SUP-1']);
    });

    it('keeps tickets readable, but not writable', async () => {
        const kanban = await setup(1);
        await finish(kanban, 'DEV-1', 'cancelled', 'not needed');
        pass(30 * DAY);
        await archive(kanban);

        const view = await kanban.ticket('DEV-1');
        expect(view.ticket.archivedAt).not.toBeNull();
        expect(view.ticket.updatedAt).toBe(NOW.toISOString());
        expect(view.ticket.content).toBe('');
        expect((await kanban.log('DEV-1')).map((entry) => entry.type)).toEqual(['create', 'move', 'archive']);
        await expect(kanban.move('DEV-1', 'backlog')).rejects.toThrow('DEV-1 is archived');
        await expect(kanban.comment('DEV-1', 'human', 'x')).rejects.toThrow('DEV-1 is archived');
    });

    it('does not block other tickets again, or reuse the number', async () => {
        const kanban = await setup(2);
        await kanban.block('DEV-2', { ticket: 'DEV-1' });
        await finish(kanban, 'DEV-1');
        pass(30 * DAY);
        await archive(kanban);

        expect((await kanban.ticket('DEV-2')).blocked).toBe(false);
        expect((await kanban.createTicket('development', { title: 'a', priority: 1 })).ticket.id).toBe('DEV-3');
    });

    it('leaves a ticket alone that was reopened', async () => {
        const kanban = await setup(1);
        await finish(kanban, 'DEV-1');
        pass(30 * DAY);
        await kanban.move('DEV-1', 'backlog');

        expect(await archive(kanban)).toEqual([]);
        expect(await get(kanban, 'DEV-1')).toMatchObject({ status: 'backlog', archivedAt: null });
    });
});
