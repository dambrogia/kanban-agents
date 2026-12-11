import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotFoundError } from '#src/service/errors';
import { popFrom, queueOf } from '#src/service/queue';
import type { Ticket } from '#src/service/ticket';
import { tempBoards } from './support/kanban.js';

const MINUTE = 60_000;

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-15T12:00:00.000Z') }); });
afterEach(() => { vi.useRealTimers(); });

const ids = (tickets: Ticket[]) => tickets.map((ticket) => ticket.id);
const later = () => vi.setSystemTime(Date.now() + MINUTE);

describe('one queue for several boards', () => {
    it('goes by priority, then furthest along, then oldest by creation', () => {
        const { boards: [dev, sup] } = tempBoards();
        // SUP-1 is older than DEV-3, although its number is lower than DEV-2's
        dev.createTicket({ title: 'a', priority: 2, status: 'ready' });
        dev.createTicket({ title: 'a', priority: 2, status: 'ready' });
        later();
        sup.createTicket({ title: 'a', priority: 2, status: 'ready' });
        later();
        dev.createTicket({ title: 'a', priority: 2, status: 'ready' });
        sup.createTicket({ title: 'a', priority: 1, status: 'ready' });
        sup.createTicket({ title: 'a', priority: 2, status: 'ready' }).move('in-progress');

        expect(ids(queueOf([dev, sup]))).toEqual(['SUP-2', 'SUP-3', 'DEV-1', 'DEV-2', 'SUP-1', 'DEV-3']);
    });

    it('only includes the boards it is given, once each', () => {
        const { boards: [dev, sup, ops] } = tempBoards();
        dev.createTicket({ title: 'a', priority: 1 });
        ops.createTicket({ title: 'a', priority: 1 });

        expect(ids(queueOf([dev, sup, dev]))).toEqual(['DEV-1']);
        expect(ids(queueOf([ops]))).toEqual(['OPS-1']);
    });

    it('filters by status on the boards that have it, and rejects one that no board has', () => {
        const { boards: [dev, sup] } = tempBoards();
        dev.createTicket({ title: 'a', priority: 1, status: 'ready' });
        dev.createTicket({ title: 'a', priority: 1 });
        sup.createTicket({ title: 'a', priority: 1, status: 'ready' });

        expect(ids(queueOf([dev, sup], ['ready']))).toEqual(['DEV-1', 'SUP-1']);
        expect(() => queueOf([dev, sup], ['nope'])).toThrow(NotFoundError);
    });

    it('pops across the boards, up to a limit counted only on those boards', () => {
        const { boards: [dev, sup, ops] } = tempBoards();
        for (const board of [dev, sup, ops]) {
            board.createTicket({ title: 'a', priority: 1 });
            board.createTicket({ title: 'a', priority: 1 });
            later();
        }
        ops.pop();
        ops.pop();

        // OPS has 2 taken, but it isn't in this group
        expect(popFrom([dev, sup], { maxTaken: 2 })?.id).toBe('DEV-1');
        expect(popFrom([dev, sup], { maxTaken: 2 })?.id).toBe('DEV-2');
        expect(popFrom([dev, sup], { maxTaken: 2 })).toBeUndefined();
        expect(popFrom([sup, ops], { maxTaken: 3 })?.id).toBe('SUP-1');
        expect(popFrom([sup, ops], { maxTaken: 3 })).toBeUndefined();
        expect(popFrom([dev, sup])?.id).toBe('SUP-2');
    });
});
