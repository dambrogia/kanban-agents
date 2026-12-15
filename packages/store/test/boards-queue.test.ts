import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotFoundError, type Kanban, type TicketMeta, type TicketView } from '@kanban-agents/core';
import { tempBoards } from './support/kanban.js';

const MINUTE = 60_000;

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-15T12:00:00.000Z') }); });
afterEach(() => { vi.useRealTimers(); });

const ids = (tickets: TicketView<TicketMeta>[]) => tickets.map(({ ticket }) => ticket.id);
const later = () => vi.setSystemTime(Date.now() + MINUTE);
const queue = async (kanban: Kanban, boards: string[], statuses?: string[]) => ids(await kanban.peek(boards, { statuses, count: Infinity }));
const pop = async (kanban: Kanban, boards: string[], maxTaken?: number) => (await kanban.pop(boards, { maxTaken }))?.ticket.id;

describe('one queue for several boards', () => {
    it('goes by priority, then furthest along, then oldest by creation', async () => {
        const { kanban } = await tempBoards();
        const create = (board: string, priority = 2) => kanban.createTicket(board, { title: 'a', priority, status: 'ready' });
        // SUP-1 is older than DEV-3, although its number is lower than DEV-2's
        await create('DEV');
        await create('DEV');
        later();
        await create('SUP');
        later();
        await create('DEV');
        await create('SUP', 1);
        await create('SUP');
        await kanban.move('SUP-3', 'in-progress');

        expect(await queue(kanban, ['DEV', 'SUP'])).toEqual(['SUP-2', 'SUP-3', 'DEV-1', 'DEV-2', 'SUP-1', 'DEV-3']);
    });

    it('only includes the boards it is given, once each', async () => {
        const { kanban } = await tempBoards();
        await kanban.createTicket('DEV', { title: 'a', priority: 1 });
        await kanban.createTicket('OPS', { title: 'a', priority: 1 });

        expect(await queue(kanban, ['DEV', 'support', 'development'])).toEqual(['DEV-1']);
        expect(await queue(kanban, ['ops'])).toEqual(['OPS-1']);
    });

    it('filters by status on the boards that have it, and rejects one that no board has', async () => {
        const { kanban } = await tempBoards();
        await kanban.createTicket('DEV', { title: 'a', priority: 1, status: 'ready' });
        await kanban.createTicket('DEV', { title: 'a', priority: 1 });
        await kanban.createTicket('SUP', { title: 'a', priority: 1, status: 'ready' });

        expect(await queue(kanban, ['DEV', 'SUP'], ['ready'])).toEqual(['DEV-1', 'SUP-1']);
        await expect(queue(kanban, ['DEV', 'SUP'], ['nope'])).rejects.toThrow(NotFoundError);
    });

    it('pops across the boards, up to a limit counted only on those boards', async () => {
        const { kanban } = await tempBoards();
        for (const board of ['DEV', 'SUP', 'OPS']) {
            await kanban.createTicket(board, { title: 'a', priority: 1 });
            await kanban.createTicket(board, { title: 'a', priority: 1 });
            later();
        }
        await pop(kanban, ['OPS']);
        await pop(kanban, ['OPS']);

        // OPS has 2 taken, but it isn't in this group
        expect(await pop(kanban, ['DEV', 'SUP'], 2)).toBe('DEV-1');
        expect(await pop(kanban, ['DEV', 'SUP'], 2)).toBe('DEV-2');
        expect(await pop(kanban, ['DEV', 'SUP'], 2)).toBeUndefined();
        expect(await pop(kanban, ['SUP', 'OPS'], 3)).toBe('SUP-1');
        expect(await pop(kanban, ['SUP', 'OPS'], 3)).toBeUndefined();
        expect(await pop(kanban, ['DEV', 'SUP'])).toBe('SUP-2');
    });
});
