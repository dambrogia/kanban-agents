import * as fs from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Board } from '#src/service/board';
import { validateConfig } from '#src/service/config';
import { ConflictError } from '#src/service/errors';
import type { Ticket } from '#src/service/ticket';
import { exampleConfig, tempBoard } from './support/kanban.js';

const NOW = new Date('2026-06-15T23:30:00.000Z');
const MINUTE = 60_000;

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

const ids = (tickets: Ticket[]) => tickets.map((ticket) => ticket.id);
const pass = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE);
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * MINUTE).toISOString();

function setup(count: number, change: (board: ReturnType<typeof exampleConfig>) => void = () => {}) {
    const { dir } = tempBoard();
    const value = exampleConfig();
    value.root = join(dir, 'kanban');
    change(value.boards.development);

    const board = new Board('development', validateConfig(value));
    const tickets = Array.from({ length: count }, () => board.createTicket({ title: 'a', priority: 2, status: 'ready' }));

    return { board, tickets: tickets as [Ticket, Ticket, Ticket, Ticket] };
}

describe('statuses for people', () => {
    it('keeps their tickets out of the queue, but not out of the stale list', () => {
        const { board, tickets: [ticket] } = setup(1, (board) => { board.columns.active.statuses['in-progress'].queued = false; });
        ticket.move('in-progress');

        expect(board.queue()).toEqual([]);
        expect(board.pop()).toBeUndefined();
        pass(241);
        expect(board.stale()).toMatchObject([{ limitMinutes: 240 }]);
    });
});

describe('looping', () => {
    it('is reported from the visit that reaches the limit', () => {
        // the example allows 2 visits to in-progress and reports the 3rd: two failed reviews
        const { board, tickets: [ticket] } = setup(1);
        ticket.move('in-progress');
        ticket.move('in-review');
        ticket.move('in-progress');
        expect(ticket.isLooping()).toBe(false);

        ticket.move('in-review');
        ticket.move('in-progress');
        expect(ticket.isLooping()).toBe(true);
        expect(board.health({ minutes: 60, minPulled: 1 })).toMatchObject({ healthy: false, looping: ['DEV-1'] });

        // in-review has no limit
        ticket.move('in-review');
        expect(ticket.isLooping()).toBe(false);
    });
});

describe('delays', () => {
    it('keep a ticket out of the queue until the time has passed', () => {
        const { board, tickets: [ticket] } = setup(1);
        ticket.move('in-progress', { delayMinutes: 15 });

        expect(ticket.meta.waitUntil).toBe(inMinutes(15));
        expect(board.queue()).toEqual([]);
        expect(() => ticket.take()).toThrow(ConflictError);

        pass(14);
        expect(board.queue()).toEqual([]);
        pass(1);
        expect(board.pop()?.id).toBe('DEV-1');
    });

    it('can come from the status, unless the move says otherwise', () => {
        const { tickets } = setup(4, (board) => { board.columns.active.statuses['in-progress'].delayMinutes = 60; delete board.wipLimit; });
        tickets[0].move('in-progress');
        tickets[1].move('in-progress', { delayMinutes: 5 });
        tickets[2].move('in-progress', { delayMinutes: 0 });
        tickets[3].move('in-progress', { take: true });

        expect(tickets.map((ticket) => ticket.meta.waitUntil)).toEqual([inMinutes(60), inMinutes(5), null, null]);
    });

    it('also work for new tickets, and can be changed later', () => {
        const { board } = setup(0, (board) => { board.columns.todo.statuses.ready.delayMinutes = 30; });
        const fromStatus = board.createTicket({ title: 'a', priority: 1, status: 'ready' });
        const ticket = board.createTicket({ title: 'a', priority: 1, delayMinutes: 10 });
        expect([fromStatus.meta.waitUntil, ticket.meta.waitUntil]).toEqual([inMinutes(30), inMinutes(10)]);

        ticket.update({ title: 'b' });
        expect(ticket.meta.waitUntil).toBe(inMinutes(10));
        ticket.update({ delayMinutes: 20 });
        expect(ticket.meta.waitUntil).toBe(inMinutes(20));
        ticket.update({ delayMinutes: 0 });
        expect(ids(board.queue())).toEqual(['DEV-2']);
    });

    it('end with the next move, which can be made early', () => {
        const { tickets: [ticket] } = setup(1);
        ticket.move('in-progress', { delayMinutes: 15 });
        ticket.move('in-review');

        expect(ticket.meta.waitUntil).toBeNull();
    });

    it('do not count as stale', () => {
        // in-progress goes stale after 240 minutes
        const { board, tickets: [ticket] } = setup(1);
        ticket.move('in-progress', { delayMinutes: 4320 });

        pass(4320 + 240);
        expect(board.stale()).toEqual([]);
        pass(1);
        expect(board.stale()).toMatchObject([{ idleMinutes: 241 }]);
    });

    it('make no sense for taken or finished tickets', () => {
        const { board, tickets: [ticket] } = setup(1);

        expect(() => ticket.move('in-progress', { take: true, delayMinutes: 5 })).toThrow(/taken and delayed/);
        expect(() => ticket.move('cancelled', { delayMinutes: 5 })).toThrow(/finished there/);
        expect(board.ticket('DEV-1').status).toBe('ready');
    });
});

describe('activity', () => {
    it('lists takes, moves and releases of every ticket, across days', () => {
        const { board, tickets: [first, second] } = setup(2);
        board.pop();
        first.comment('a', 'not activity');
        board.ticket('DEV-1').move('in-progress', { take: true, author: 'dispatcher' });
        pass(60);
        second.move('in-progress', { take: true });
        second.release();

        expect(fs.readdirSync(board.files.activity({ board: board.id }))).toEqual(['2026-06-15.jsonl', '2026-06-16.jsonl']);
        expect(board.activity()).toEqual([
            { at: NOW.toISOString(), ticket: 'DEV-1', type: 'take', from: 'ready', to: 'ready', pulled: true },
            // it was taken already, so this doesn't count as another pull
            { at: NOW.toISOString(), ticket: 'DEV-1', type: 'move', from: 'ready', to: 'in-progress', pulled: false, author: 'dispatcher' },
            { at: inMinutes(0), ticket: 'DEV-2', type: 'move', from: 'ready', to: 'in-progress', pulled: true },
            { at: inMinutes(0), ticket: 'DEV-2', type: 'release', from: 'in-progress', to: 'in-progress', pulled: false },
        ]);
        expect(board.activity({ last: 3 }).map(({ type }) => type)).toEqual(['move', 'move', 'release']);
        expect(board.activity({ since: new Date(Date.now() - 30 * MINUTE) })).toHaveLength(2);
    });

    it('is empty on a new board', () => {
        expect(setup(0).board.activity({ last: 5 })).toEqual([]);
    });
});

describe('health', () => {
    const check = { minutes: 60, minPulled: 1 };

    it('is fine on an empty board, or when nothing waited long enough', () => {
        expect(setup(0).board.health(check)).toMatchObject({ healthy: true, problems: [] });

        const { board } = setup(2);
        pass(59);
        expect(board.health(check)).toMatchObject({ healthy: true, queue: 2, pulled: 0 });
    });

    it('fails when tickets wait and too few are pulled', () => {
        const { board } = setup(3);
        pass(60);
        expect(board.health(check)).toMatchObject({
            healthy: false,
            problems: ['pulled 0 of at least 1 in 60 minutes, while 3 waited in the queue all that time'],
        });

        board.pop();
        expect(board.health(check)).toMatchObject({ healthy: true, pulled: 1, taken: 1, queue: 2 });
        expect(board.health({ ...check, minPulled: 2 }).healthy).toBe(false);
    });

    it('accepts enough taken tickets instead of new pulls', () => {
        // taken tickets in ready go stale after 60 minutes, so check just before
        const { board } = setup(2);
        board.pop();
        pass(50);

        expect(board.health({ minutes: 40, minPulled: 1 }).healthy).toBe(false);
        expect(board.health({ minutes: 40, minPulled: 1, minTaken: 1 }).healthy).toBe(true);
        expect(board.health({ minutes: 40, minPulled: 1, minTaken: 2 }).healthy).toBe(false);
    });

    it('reports stale tickets', () => {
        const { board } = setup(1);
        board.pop();
        pass(61);

        expect(board.health(check)).toMatchObject({ healthy: false, problems: ['stale: DEV-1'], stale: ['DEV-1'] });
    });

    it('reports a stuck board, but not one that waits on purpose', () => {
        const { board, tickets: [first, second] } = setup(2, (board) => { board.columns.active.statuses['in-progress'].queued = false; });
        first.block({ reason: 'x' });
        second.block({ reason: 'x' });
        expect(board.health(check)).toMatchObject({
            healthy: false, blocked: 2, problems: ['stuck: none of the 2 unfinished tickets can be worked on, 2 are blocked'],
        });

        second.unblock();
        second.update({ delayMinutes: 10 });
        expect(board.health(check)).toMatchObject({ healthy: true, delayed: 1 });

        second.move('in-progress');
        expect(board.health(check)).toMatchObject({ healthy: true, delayed: 0, withPeople: 1 });
    });
});
