import * as fs from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Board } from '#src/service/board';
import { validateConfig } from '#src/service/config';
import { BlockedError, ConflictError, NotFoundError, WipLimitError } from '#src/service/errors';
import type { Ticket } from '#src/service/ticket';
import { exampleConfig, linkedIn, tempBoard } from './support/kanban.js';

const NOW = new Date('2026-06-15T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// lock ages come from the filesystem, so only fake Date, and only to look back from the real now
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

const ids = (tickets: Ticket[]) => tickets.map((ticket) => ticket.id);
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

function setup(count: number) {
    const { board, dir } = tempBoard();
    const tickets = Array.from({ length: count }, () => board.createTicket({ title: 'a', priority: 2, status: 'ready' }));

    return { board, dir, tickets: tickets as [Ticket, Ticket, Ticket, Ticket] };
}

function finish(ticket: Ticket, status = 'cancelled', comment?: string) {
    ticket.move(status, { comment });
}

describe('queue', () => {
    it('goes by priority, then closest to done, then oldest', () => {
        const { board, tickets: [, , third, fourth] } = setup(4);
        third.move('in-progress');
        fourth.update({ priority: 1 });

        expect(ids(board.queue())).toEqual(['DEV-4', 'DEV-3', 'DEV-1', 'DEV-2']);
    });

    it('skips finished, taken and blocked tickets', () => {
        const { board, tickets: [first, second, third] } = setup(4);
        finish(first);
        second.take();
        third.block({ reason: 'waiting on the owner' });

        expect(ids(board.queue())).toEqual(['DEV-4']);
    });

    it('can be limited to some statuses', () => {
        const { board, tickets: [first] } = setup(2);
        first.move('in-progress');

        expect(ids(board.queue(['ready']))).toEqual(['DEV-2']);
        expect(() => board.queue(['nope'])).toThrow(NotFoundError);
    });

    it('pops each ticket once, without moving it', () => {
        const { board } = setup(2);

        expect(board.pop()?.id).toBe('DEV-1');
        expect(board.pop()?.id).toBe('DEV-2');
        expect(board.pop()).toBeUndefined();
        expect(board.ticket('DEV-1').status).toBe('ready');
        expect(board.ticket('DEV-1').meta.takenAt).toBe(NOW.toISOString());
        expect(board.ticket('DEV-1').log()).toEqual([{ type: 'take', at: NOW.toISOString() }]);
    });

    it('offers a ticket again once it is moved or released', () => {
        const { board, tickets: [first, second] } = setup(2);
        board.pop();
        board.pop();
        board.ticket(first.id).move('in-progress');
        board.ticket(second.id).release('dispatcher');

        expect(ids(board.queue())).toEqual(['DEV-1', 'DEV-2']);
        expect(() => board.ticket('DEV-1').release()).toThrow('not taken');
    });

    it('keeps a ticket out of the queue when it is moved and taken at once', () => {
        const { board, tickets: [ticket] } = setup(1);
        board.pop();
        ticket.move('in-progress', { take: true });
        expect(board.queue()).toEqual([]);

        ticket.move('in-review');
        expect(ids(board.queue())).toEqual(['DEV-1']);
    });

    it('only pops while fewer tickets than the limit are taken', () => {
        const { board, tickets: [first] } = setup(3);
        expect(board.pop([], { maxTaken: 1 })?.id).toBe('DEV-1');
        expect(board.pop([], { maxTaken: 1 })).toBeUndefined();
        expect(board.pop([], { maxTaken: 2 })?.id).toBe('DEV-2');

        // the limit counts every taken ticket on the board, also in statuses it didn't ask for
        expect(board.pop(['ready'], { maxTaken: 2 })).toBeUndefined();

        // moved without --take, so it is free again, and closest to done
        board.ticket(first.id).move('in-progress');
        expect(board.pop([], { maxTaken: 2 })?.id).toBe('DEV-1');
    });

    it('does not take a ticket that was taken after it was loaded', () => {
        const { board, tickets: [first] } = setup(1);
        board.pop();

        expect(() => first.take()).toThrow(ConflictError);
    });
});

describe('assignees', () => {
    it('are set by a move and cleared by the next one', () => {
        const { board, tickets: [ticket] } = setup(1);
        ticket.move('in-progress', { assignees: ['builder', 'product-growth'] });
        expect(board.ticket('DEV-1').meta.assignees).toEqual(['builder', 'product-growth']);

        ticket.move('in-review');
        expect(board.ticket('DEV-1').meta.assignees).toEqual([]);
        expect(() => ticket.update({ assignees: ['Not A Name'] })).toThrow(/assignees/);
    });
});

describe('visits', () => {
    it('counts how often the ticket entered its current status', () => {
        const { tickets: [ticket] } = setup(1);
        expect(ticket.visits()).toBe(1);

        ticket.move('in-progress');
        ticket.move('in-review');
        ticket.move('in-progress');
        expect(ticket.visits()).toBe(2);

        ticket.move('ready');
        expect(ticket.visits()).toBe(2);
    });
});

describe('blocking', () => {
    it('only lets a blocked ticket move to the end column', () => {
        const { board, tickets: [first, second] } = setup(2);
        first.block({ ticket: second.id, reason: 'needs the API' });

        expect(first.edges()).toEqual({ cancelled: 'No longer needed' });
        expect(() => first.move('in-progress')).toThrow(BlockedError);
        expect(() => first.move('in-progress')).toThrow('DEV-1 is blocked by DEV-2');
        expect(ids(board.blocked())).toEqual(['DEV-1']);

        first.move('cancelled');
        expect(board.blocked()).toEqual([]);
    });

    it('ends when every blocker is finished, and passes on why', () => {
        const { board, tickets: [first, second, third] } = setup(3);
        first.block({ ticket: second.id });
        first.block({ ticket: third.id });

        finish(second, 'cancelled', 'API was discontinued');
        expect(board.ticket('DEV-1').isBlocked()).toBe(true);

        finish(third);
        const ticket = board.ticket('DEV-1');
        expect(ticket.isBlocked()).toBe(false);
        expect(ticket.blockers()).toMatchObject([
            { ticket: 'DEV-2', status: 'cancelled', blocking: false },
            { ticket: 'DEV-3', status: 'cancelled', blocking: false },
        ]);
        expect(ticket.log()).toContainEqual({
            type: 'blocker-finished', ticket: 'DEV-2', status: 'cancelled', comment: 'API was discontinued', at: NOW.toISOString(),
        });
    });

    it('can be removed early, per ticket or for everything that is not a ticket', () => {
        const { tickets: [first, second] } = setup(2);
        first.block({ ticket: second.id });
        first.block({ reason: 'waiting on the owner' });

        first.unblock();
        expect(first.blockers()).toMatchObject([{ ticket: 'DEV-2' }]);
        expect(() => first.unblock()).toThrow(NotFoundError);

        first.unblock(second.id);
        expect(first.isBlocked()).toBe(false);
    });

    it('replaces the reason when blocked by the same ticket again', () => {
        const { tickets: [first, second] } = setup(2);
        first.block({ ticket: second.id, reason: 'old' });
        first.block({ ticket: second.id, reason: 'new' });

        expect(first.blockers()).toMatchObject([{ ticket: 'DEV-2', reason: 'new' }]);
    });

    it('rejects loops, and blockers that make no sense', () => {
        const { tickets: [first, second, third, fourth] } = setup(4);
        first.block({ ticket: second.id });
        second.block({ ticket: third.id });
        finish(fourth);

        expect(() => third.block({ ticket: first.id })).toThrow(/waiting on DEV-3 itself/);
        expect(() => first.block({ ticket: first.id })).toThrow(/waiting on DEV-1 itself/);
        expect(() => first.block({ ticket: 'DEV-99' })).toThrow(NotFoundError);
        expect(() => first.block({ ticket: fourth.id })).toThrow('DEV-4 is already cancelled');
        expect(() => fourth.block({ reason: 'x' })).toThrow('DEV-4 is already cancelled');
        expect(() => first.block({})).toThrow('needs a ticket or a reason');
    });

    it('works across boards', () => {
        const { dir } = tempBoard();
        const value = exampleConfig();
        value.root = join(dir, 'kanban');
        value.boards.support = { ...value.boards.development, id: 'support', prefix: 'SUP' };
        const config = validateConfig(value);
        const blocked = Board.find('DEV', config).createTicket({ title: 'a', priority: 1 });
        const blocker = Board.find('support', config).createTicket({ title: 'b', priority: 1 });

        blocked.block({ ticket: blocker.id });
        expect(blocked.isBlocked()).toBe(true);
        expect(() => blocker.block({ ticket: blocked.id })).toThrow(/itself/);

        finish(blocker);
        expect(Board.ticket('DEV-1', config).isBlocked()).toBe(false);
        expect(Board.ticket('DEV-1', config).log().at(-1)).toMatchObject({ type: 'blocker-finished', ticket: 'SUP-1' });
    });
});

describe('stale', () => {
    // in ready, waiting tickets go stale after 24 hours and taken ones after 1; in in-progress after 4 and 2
    const stale = (board: Board) => ids(board.stale().map(({ ticket }) => ticket));

    it('goes by the limit of each status, longest idle first', () => {
        const { board, tickets: [first, , third] } = setup(3);
        third.move('in-progress');
        finish(first);

        pass(5 * HOUR);
        expect(stale(board)).toEqual(['DEV-3']);

        third.comment('builder', 'still going');
        pass(20 * HOUR);
        expect(stale(board)).toEqual(['DEV-2', 'DEV-3']);
    });

    it('starts counting again when a ticket is popped, by the limit for taken tickets', () => {
        const { board } = setup(1);
        pass(23 * HOUR);
        board.pop();
        pass(HOUR);
        expect(stale(board)).toEqual([]);

        pass(60_000);
        expect(board.stale()).toMatchObject([{ idleMinutes: 61, limitMinutes: 60 }]);
    });

    it('has a limit for taken tickets per status', () => {
        const { board, tickets: [first, second] } = setup(2);
        first.take();
        second.move('in-progress', { take: true });

        pass(61 * 60_000);
        expect(stale(board)).toEqual(['DEV-1']);

        pass(60 * 60_000);
        expect(stale(board).sort()).toEqual(['DEV-1', 'DEV-2']);
    });

    it('finds taken tickets even in a status that never goes stale', () => {
        const { board } = tempBoard();
        board.createTicket({ title: 'a', priority: 1, status: 'backlog' }).take();
        board.createTicket({ title: 'b', priority: 1, status: 'backlog' });
        pass(100 * HOUR);

        expect(stale(board)).toEqual(['DEV-1']);
    });

    it('does not count time spent blocked', () => {
        const { board, tickets: [first, second] } = setup(2);
        first.block({ ticket: second.id });
        pass(100 * HOUR);
        expect(stale(board)).toEqual(['DEV-2']);

        finish(second);
        expect(stale(board)).toEqual([]);
    });
});

describe('WIP limit', () => {
    // the board allows 3 unfinished tickets
    function full(change: (board: ReturnType<typeof exampleConfig>) => void = () => {}) {
        const { dir } = tempBoard();
        const value = exampleConfig();
        value.root = join(dir, 'kanban');
        change(value.boards.development);

        const board = new Board('development', validateConfig(value));
        for (let i = 0; i < 5; i++) {
            board.createTicket({ title: 'a', priority: 2, status: 'ready' });
        }
        [1, 2, 3].forEach((number) => board.ticket(`DEV-${number}`).move('in-progress'));

        return board;
    }

    it('stops new tickets from starting until one is finished', () => {
        const board = full();
        const ticket = board.ticket('DEV-4');

        expect(() => ticket.move('in-progress')).toThrow(WipLimitError);
        expect(() => ticket.move('in-progress')).toThrow("DEV-4 can't start yet: board development is at its limit of 3 unfinished tickets");
        expect(Object.keys(ticket.edges())).toEqual(['backlog', 'cancelled']);
        expect(ticket.fullEdges()).toEqual(['in-progress']);

        board.ticket('DEV-1').move('in-review');
        expect(() => ticket.move('in-progress')).toThrow(WipLimitError);

        board.ticket('DEV-1').move('done');
        ticket.move('in-progress');
        expect(board.wip()).toBe(3);
    });

    it('never stops a ticket that was started, forward or back', () => {
        const board = full();
        const ticket = board.ticket('DEV-1');

        ticket.move('in-review');
        ticket.move('in-progress');
        ticket.move('in-review');
        ticket.move('done');
        expect(ticket.status).toBe('done');
    });

    it('does not count columns that opt out', () => {
        const board = full((board) => { board.columns.review.countsTowardWip = false; });
        board.ticket('DEV-1').move('in-review');
        expect(board.wip()).toBe(2);

        // going back is still allowed, even though that puts the board over its limit
        board.ticket('DEV-4').move('in-progress');
        board.ticket('DEV-1').move('in-progress');
        expect(board.wip()).toBe(4);
    });

    it('only keeps new work out of the queue', () => {
        const board = full();
        board.createTicket({ title: 'a', priority: 9, status: 'backlog' });

        // ready has nowhere to go, but backlog can still move to ready
        expect(ids(board.queue())).toEqual(['DEV-1', 'DEV-2', 'DEV-3', 'DEV-6']);

        board.ticket('DEV-1').move('cancelled');
        expect(ids(board.queue())).toContain('DEV-4');
    });

    it('lets a ticket start if started work is waiting on it', () => {
        const board = full();
        board.ticket('DEV-1').block({ ticket: 'DEV-4' });

        expect(ids(board.queue())).toEqual(['DEV-2', 'DEV-3', 'DEV-4']);
        expect(board.ticket('DEV-4').fullEdges()).toEqual([]);
        expect(() => board.ticket('DEV-5').move('in-progress')).toThrow(WipLimitError);

        board.ticket('DEV-4').move('in-progress');
        expect(board.wip()).toBe(4);
    });

    it('lets it start through other blockers too, but only while they matter', () => {
        const board = full();
        board.ticket('DEV-1').block({ ticket: 'DEV-4' });
        board.ticket('DEV-4').block({ ticket: 'DEV-5' });
        expect(ids(board.queue())).toEqual(['DEV-2', 'DEV-3', 'DEV-5']);

        // nothing started waits on either of them any more
        board.ticket('DEV-1').unblock('DEV-4');
        expect(ids(board.queue())).toEqual(['DEV-1', 'DEV-2', 'DEV-3']);
        expect(() => board.ticket('DEV-5').move('in-progress')).toThrow(WipLimitError);
    });

    it('is optional', () => {
        const board = full((board) => { delete board.wipLimit; });
        board.ticket('DEV-4').move('in-progress');

        expect(board.wip()).toBe(4);
    });
});

describe('archive', () => {
    it('moves finished tickets to the day of their last update', () => {
        const { board, dir, tickets: [first, second] } = setup(3);
        finish(first);
        pass(DAY);
        finish(second);
        pass(29 * DAY);

        // DEV-1 is exactly 30 days old, DEV-2 29, and DEV-3 isn't finished
        expect(ids(board.archive(30))).toEqual(['DEV-1']);
        expect(fs.readdirSync(join(dir, 'kanban/boards/development/archives/2026/06/15/DEV-1')).sort())
            .toEqual(['attachments', 'log.jsonl', 'meta.json', 'ticket.md']);
        expect(fs.existsSync(join(dir, 'kanban/boards/development/tickets/DEV-1'))).toBe(false);
        expect(linkedIn(board, 'DEV-1')).toEqual([]);
        expect(board.archive(30)).toEqual([]);
        expect(board.repair()).toEqual([]);
    });

    it('keeps tickets readable, but not writable', () => {
        const { board, tickets: [first] } = setup(1);
        finish(first, 'cancelled', 'not needed');
        pass(30 * DAY);
        board.archive(30);

        const archived = board.ticket('DEV-1');
        expect(archived.archived).toBe(true);
        expect(archived.meta.updatedAt).toBe(NOW.toISOString());
        expect(archived.log()).toHaveLength(1);
        expect(archived.content()).toBe('');
        expect(() => archived.move('backlog')).toThrow('DEV-1 is archived');
    });

    it('does not block other tickets again, or reuse the number', () => {
        const { board, tickets: [first, second] } = setup(2);
        second.block({ ticket: first.id });
        finish(first);
        pass(30 * DAY);
        board.archive(30);

        expect(board.ticket('DEV-2').isBlocked()).toBe(false);
        expect(board.createTicket({ title: 'a', priority: 1 }).id).toBe('DEV-3');
    });

    it('leaves a ticket alone if it was reopened after it was loaded', () => {
        const { board, tickets: [first] } = setup(1);
        finish(first);
        pass(30 * DAY);
        board.ticket('DEV-1').move('backlog');

        expect(first.archive(new Date())).toBe(false);
        expect(linkedIn(board, 'DEV-1')).toEqual(['backlog']);
    });
});
