import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError, Kanban, validateConfig } from '@kanban-agents/core';
import { exampleConfig, tempBoards, tempKanban } from './support/kanban.js';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-15T12:00:00.000Z') }); });
afterEach(() => { vi.useRealTimers(); });

const DAY = 24 * 3_600_000;

describe('blockers that are gone or finished', () => {
    it('count as still blocking when their board left the config, without breaking anything else', async () => {
        const { kanban, storage } = await tempBoards();
        await kanban.createTicket('development', { title: 'a', priority: 1, status: 'ready' });
        await kanban.createTicket('development', { title: 'b', priority: 2, status: 'ready' });
        await kanban.createTicket('ops', { title: 'c', priority: 1, status: 'ready' });
        await kanban.block('DEV-1', { ticket: 'OPS-1' });

        // the same tickets, with the ops board removed from the config
        const value = exampleConfig();
        value.boards.support = { ...value.boards.development, id: 'support', prefix: 'SUP' };
        const without = new Kanban(storage, validateConfig(value));

        expect((await without.ticket('DEV-1')).blockers).toEqual([{ ticket: 'OPS-1', at: expect.any(String), status: null, blocking: true }]);
        expect((await without.peek(['development'], { count: 5 })).map(({ ticket }) => ticket.id)).toEqual(['DEV-2']);
        expect((await without.columns('development')).find(({ column }) => column.id === 'todo')!.tickets).toHaveLength(2);
        await without.unblock('DEV-1', 'OPS-1');
        expect((await without.ticket('DEV-1')).blocked).toBe(false);
    });

    it('leave no note on tickets that are already finished', async () => {
        const { kanban } = await tempBoards();
        await kanban.createTicket('development', { title: 'a', priority: 1, status: 'ready' });
        await kanban.createTicket('development', { title: 'b', priority: 1, status: 'ready' });
        await kanban.createTicket('development', { title: 'c', priority: 1, status: 'ready' });
        await kanban.block('DEV-2', { ticket: 'DEV-1' });
        await kanban.block('DEV-3', { ticket: 'DEV-1' });
        // a blocked ticket can still be dropped
        await kanban.move('DEV-2', 'cancelled');
        const dropped = (await kanban.ticket('DEV-2')).ticket;

        await kanban.move('DEV-1', 'cancelled', { comment: 'not needed' });

        expect((await kanban.ticket('DEV-2')).ticket).toEqual(dropped);
        expect((await kanban.log('DEV-3')).at(-1)).toMatchObject({ type: 'blocker-finished', ticket: 'DEV-1', comment: 'not needed' });
    });

    it('stay finished for archived tickets', async () => {
        const { kanban } = await tempBoards();
        await kanban.createTicket('development', { title: 'a', priority: 1, status: 'ready' });
        await kanban.createTicket('development', { title: 'b', priority: 1, status: 'ready' });
        await kanban.block('DEV-1', { ticket: 'DEV-2' });
        await kanban.move('DEV-1', 'cancelled');
        await kanban.move('DEV-2', 'cancelled');
        vi.setSystemTime(Date.now() + 31 * DAY);
        expect(await kanban.archive(undefined, 30)).toHaveLength(2);

        const archived = await kanban.ticket('DEV-1');
        expect(archived.blocked).toBe(false);
        expect(archived.blockers).toEqual([{ ticket: 'DEV-2', at: expect.any(String), status: 'cancelled', blocking: false }]);
    });
});

describe('the owner', () => {
    it('is the only one who lifts blockers that are not tickets', async () => {
        const { kanban } = await tempBoards();
        await kanban.createTicket('development', { title: 'a', priority: 1, status: 'ready' });
        await kanban.block('DEV-1', { reason: 'Owner: the API key' });

        await expect(kanban.unblock('DEV-1')).rejects.toThrow(ForbiddenError);
        expect((await kanban.ticket('DEV-1')).blocked).toBe(true);
        await kanban.unblock('DEV-1', undefined, 'human', { owner: true });
        expect((await kanban.ticket('DEV-1')).blocked).toBe(false);
    });

    it('is the only one who moves a ticket out of a status where people decide', async () => {
        const { kanban } = await tempKanban((value) => {
            value.boards.development.columns.todo.statuses.ready.hitl = 'by-design';
        });
        await kanban.createTicket('development', { title: 'a', priority: 1, status: 'ready' });

        await expect(kanban.move('DEV-1', 'in-progress')).rejects.toThrow(ForbiddenError);
        expect((await kanban.move('DEV-1', 'in-progress', { owner: true })).ticket.status).toBe('in-progress');
        // and anyone moves it on from there
        expect((await kanban.move('DEV-1', 'in-review')).ticket.status).toBe('in-review');
    });
});
