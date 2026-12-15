import { describe, expect, it } from 'vitest';
import { NotFoundError } from '@kanban-agents/core';
import { tempKanban } from './support/kanban.js';

describe('creating tickets', () => {
    it('stores the ticket, its markdown and who created it, in the first status of the start column', async () => {
        const { kanban } = await tempKanban();
        const created = await kanban.createTicket('development', { title: 'First', priority: 2, tags: { area: 'api' }, content: '# Hello\n', author: 'human' });

        expect(created.ticket.id).toBe('DEV-1');
        expect((await kanban.ticket('DEV-1')).ticket).toEqual({
            id: 'DEV-1', board: 'development', title: 'First', status: 'backlog', priority: 2, tags: { area: 'api' }, assignees: [],
            takenAt: null, waitUntil: null, blockedBy: [], hold: null, pendingMove: null, visits: { backlog: 1 }, content: '# Hello\n',
            version: 1, createdBy: 'human', createdByToken: null, createdAt: expect.any(String), updatedAt: created.ticket.createdAt, archivedAt: null,
        });
        expect((await kanban.createTicket('DEV', { title: 'By prefix', priority: 1 })).ticket.id).toBe('DEV-2');
    });

    it('only allows statuses in the start column', async () => {
        const { kanban } = await tempKanban();

        expect((await kanban.createTicket('development', { title: 'a', priority: 1, status: 'ready' })).ticket.status).toBe('ready');
        await expect(kanban.createTicket('development', { title: 'b', priority: 1, status: 'done' })).rejects.toThrow(/start column/);
        await expect(kanban.createTicket('development', { title: 'b', priority: 1, status: 'nope' })).rejects.toThrow(NotFoundError);
    });

    it('does not use up a number on invalid input', async () => {
        const { kanban } = await tempKanban();

        await expect(kanban.createTicket('development', { title: 'a', priority: 1.5 })).rejects.toThrow(/priority/);
        await expect(kanban.createTicket('development', { title: ' ', priority: 1 })).rejects.toThrow(/title/);
        await expect(kanban.createTicket('development', { title: 'a', priority: 1, tags: { 'a:b': 'x' } })).rejects.toThrow(/tags/);
        expect((await kanban.createTicket('development', { title: 'a', priority: 1 })).ticket.id).toBe('DEV-1');
    });

    it('counts numbers per board', async () => {
        const { kanban } = await tempKanban((value) => { value.boards.ops = { ...value.boards.development, prefix: 'OPS' }; });
        await kanban.createTicket('development', { title: 'a', priority: 1 });

        expect((await kanban.createTicket('ops', { title: 'a', priority: 1 })).ticket.id).toBe('OPS-1');
        expect((await kanban.createTicket('development', { title: 'a', priority: 1 })).ticket.id).toBe('DEV-2');
    });
});

describe('finding tickets', () => {
    it('rejects unknown IDs', async () => {
        const { kanban } = await tempKanban();
        await kanban.createTicket('development', { title: 'a', priority: 1 });

        expect((await kanban.ticket('DEV-1')).ticket.title).toBe('a');
        for (const id of ['DEV-2', 'OPS-1', 'DEV-01', '../tickets/DEV-1', 'DEV-1-2']) {
            await expect(kanban.ticket(id), id).rejects.toThrow(NotFoundError);
        }
        await expect(kanban.columns('nope')).rejects.toThrow(NotFoundError);
    });

    it('sorts a column by priority, then oldest', async () => {
        const { kanban } = await tempKanban();
        // enough tickets that DEV-10 would sort before DEV-2 as text
        for (const priority of [10, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1]) {
            await kanban.createTicket('development', { title: 'a', priority });
        }

        const todo = (await kanban.columns('development')).find(({ column }) => column.id === 'todo')!;
        expect(todo.tickets.map(({ ticket }) => Number(ticket.id.slice(4)))).toEqual([11, 2, 3, 4, 5, 6, 7, 8, 9, 10, 1]);
    });
});
