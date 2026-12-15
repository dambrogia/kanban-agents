import { describe, expect, it } from 'vitest';
import { InvalidError, NotFoundError } from '@kanban-agents/core';
import { tempBoards } from './support/kanban.js';

/** DEV-1 and OPS-1 about login, DEV-2 about billing, and DEV-3 about login but archived. */
async function setup() {
    const { kanban } = await tempBoards();
    await kanban.createTicket('DEV', { title: 'Login fails', priority: 1 });
    await kanban.createTicket('DEV', { title: 'Billing', priority: 1, content: 'Invoices are late.' });
    await kanban.createTicket('DEV', { title: 'Old login', priority: 1 });
    await kanban.createTicket('OPS', { title: 'Login alerts', priority: 1, tags: { area: 'auth' } });
    await kanban.move('DEV-3', 'cancelled');
    await kanban.archive(['DEV'], 0);

    return kanban;
}

const ids = (result: { hits: { id: string }[] }) => result.hits.map((hit) => hit.id).sort();

describe('search', () => {
    it('finds tickets on every board, archived ones too', async () => {
        const kanban = await setup();
        const result = await kanban.search('login');

        expect(result.total).toBe(3);
        expect(ids(result)).toEqual(['DEV-1', 'DEV-3', 'OPS-1']);
        expect(result.hits.find((hit) => hit.id === 'DEV-3')).toMatchObject({ archived: true, status: 'cancelled' });
    });

    it('leaves out archived tickets when asked', async () => {
        const kanban = await setup();

        expect(ids(await kanban.search('login', { archived: false }))).toEqual(['DEV-1', 'OPS-1']);
    });

    it('takes boards by ID or prefix, and rejects unknown ones', async () => {
        const kanban = await setup();

        expect(ids(await kanban.search('login', { boards: ['DEV'] }))).toEqual(['DEV-1', 'DEV-3']);
        expect(ids(await kanban.search('login', { boards: ['ops', 'support'] }))).toEqual(['OPS-1']);
        await expect(kanban.search('login', { boards: ['nope'] })).rejects.toThrow(NotFoundError);
    });

    it('finds tag values and the markdown, and counts every match while it shows a limited number', async () => {
        const kanban = await setup();

        expect(ids(await kanban.search('auth'))).toEqual(['OPS-1']);
        expect(ids(await kanban.search('invoices'))).toEqual(['DEV-2']);
        expect(await kanban.search('login', { limit: 1 })).toMatchObject({ total: 3, hits: [expect.anything()] });
    });

    it('needs a word to find, not only words to leave out', async () => {
        const kanban = await setup();

        await expect(kanban.search('-login')).rejects.toThrow(InvalidError);
        await expect(kanban.search('  ')).rejects.toThrow(InvalidError);
    });
});
