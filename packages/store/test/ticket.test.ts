import { describe, expect, it } from 'vitest';
import { ConflictError, InvalidError, MoveError, NotFoundError } from '@kanban-agents/core';
import { tempKanban } from './support/kanban.js';

async function setup(change?: Parameters<typeof tempKanban>[0]) {
    const { kanban } = await tempKanban(change);
    await kanban.createTicket('development', { title: 'a', priority: 3, status: 'ready', content: 'body' });

    return { kanban };
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe('moving', () => {
    it('updates the ticket and logs each move', async () => {
        const { kanban } = await setup();
        await kanban.move('DEV-1', 'in-progress', { author: 'agent-1', comment: 'starting' });
        const moved = await kanban.move('DEV-1', 'in-review');

        const saved = await kanban.ticket('DEV-1');
        expect(saved).toEqual(moved);
        expect(saved.ticket.status).toBe('in-review');
        expect(await kanban.log('DEV-1')).toEqual([
            { type: 'create', status: 'ready', at: saved.ticket.createdAt },
            { type: 'move', from: 'ready', to: 'in-progress', at: expect.any(String), author: 'agent-1', comment: 'starting' },
            { type: 'move', from: 'in-progress', to: 'in-review', at: saved.ticket.updatedAt },
        ]);
        expect(saved.ticket.content).toBe('body');
    });

    it('rejects a move the edges do not allow, and says what is allowed', async () => {
        const { kanban } = await setup();
        const before = await kanban.ticket('DEV-1');

        await expect(kanban.move('DEV-1', 'done')).rejects.toThrow(MoveError);
        await expect(kanban.move('DEV-1', 'done')).rejects.toThrow('DEV-1: ready -> done is not allowed; allowed: backlog, in-progress, cancelled');
        expect(await kanban.ticket('DEV-1')).toEqual(before);
    });

    it('fails if someone else moved the ticket first', async () => {
        const { kanban } = await setup();
        await kanban.move('DEV-1', 'in-progress');

        // allowed from both ready and in-progress, so only the conflict check can stop it
        await expect(kanban.move('DEV-1', 'cancelled', { from: 'ready' })).rejects.toThrow(ConflictError);
        expect((await kanban.ticket('DEV-1')).ticket.status).toBe('in-progress');
    });

    it('fails if the ticket does not exist', async () => {
        const { kanban } = await setup();

        await expect(kanban.move('DEV-9', 'in-progress')).rejects.toThrow(NotFoundError);
    });
});

describe('updating', () => {
    it('keeps fields that someone else changed', async () => {
        const { kanban } = await setup();
        await kanban.update('DEV-1', { title: 'b' });
        await kanban.update('DEV-1', { priority: 1, content: 'new' });

        expect((await kanban.ticket('DEV-1')).ticket).toMatchObject({ title: 'b', priority: 1, content: 'new' });
    });

    it('writes nothing if a field is invalid', async () => {
        const { kanban } = await setup();
        const before = await kanban.ticket('DEV-1');

        await expect(kanban.update('DEV-1', { priority: 0, content: 'new' })).rejects.toThrow(/priority/);
        await expect(kanban.update('DEV-1', { assignees: ['Not Valid'], content: 'new' })).rejects.toThrow(/assignees/);
        await expect(kanban.update('DEV-1', { extra: 1 } as never)).rejects.toThrow(/extra/);
        await expect(kanban.update('DEV-1', { title: ' ' })).rejects.toThrow(InvalidError);
        expect(await kanban.ticket('DEV-1')).toEqual(before);
    });

    it('limits the markdown to limits.ticketBytes, counted in bytes', async () => {
        const { kanban } = await setup((config) => { config.limits = { ticketBytes: 10 }; });

        await expect(kanban.createTicket('development', { title: 'b', priority: 1, content: 'x'.repeat(11) }))
            .rejects.toThrow("The ticket's markdown is 11 bytes, but the most is 10");
        await expect(kanban.update('DEV-1', { content: 'é'.repeat(6) })).rejects.toThrow(/12 bytes/);
        expect((await kanban.ticket('DEV-1')).ticket.content).toBe('body');

        await kanban.update('DEV-1', { content: 'é'.repeat(5) });
        expect((await kanban.ticket('DEV-1')).ticket.content).toBe('é'.repeat(5));
        // the failed create used up no number
        expect((await kanban.createTicket('development', { title: 'b', priority: 1 })).ticket.id).toBe('DEV-2');
    });
});

describe('comments and reasons', () => {
    it('are limited to 2000 characters, and nothing is written past that', async () => {
        const { kanban } = await setup();
        const before = await kanban.ticket('DEV-1');
        const long = 'x'.repeat(2001);

        await expect(kanban.comment('DEV-1', 'a', long)).rejects.toThrow('The comment is 2001 characters, but the most is 2000');
        await expect(kanban.move('DEV-1', 'in-progress', { comment: long })).rejects.toThrow(/The comment is/);
        await expect(kanban.block('DEV-1', { reason: long })).rejects.toThrow(/The reason is/);
        expect(await kanban.ticket('DEV-1')).toEqual(before);
        expect((await kanban.log('DEV-1')).map(({ type }) => type)).toEqual(['create']);

        await kanban.comment('DEV-1', 'a', long.slice(1));
        expect(await kanban.log('DEV-1')).toHaveLength(2);
    });
});

describe('attachments', () => {
    it('are stored by name, also in subfolders, and replaced by name', async () => {
        const { kanban } = await setup();
        expect(await kanban.attachments('DEV-1')).toEqual([]);

        await kanban.attach('DEV-1', 'requirements.md', bytes('old'));
        await kanban.attach('DEV-1', 'requirements.md', bytes('# Requirements\n'));
        await kanban.attach('DEV-1', 'mocks/home.png', new Uint8Array([137, 80, 78, 71, 0]));

        expect(await kanban.attachments('DEV-1')).toEqual([
            { name: 'mocks/home.png', bytes: 5, sha256: expect.any(String), isText: false, updatedAt: expect.any(String) },
            { name: 'requirements.md', bytes: 15, sha256: expect.any(String), isText: true, updatedAt: expect.any(String) },
        ]);
        expect(new TextDecoder().decode((await kanban.attachment('DEV-1', 'requirements.md')).bytes)).toBe('# Requirements\n');

        await kanban.detach('DEV-1', 'mocks/home.png');
        expect((await kanban.attachments('DEV-1')).map(({ name }) => name)).toEqual(['requirements.md']);
        await expect(kanban.detach('DEV-1', 'mocks/home.png')).rejects.toThrow(NotFoundError);
        await expect(kanban.attachment('DEV-1', 'mocks/home.png')).rejects.toThrow(NotFoundError);
        await expect(kanban.attach('DEV-9', 'a.md', bytes('a'))).rejects.toThrow(NotFoundError);
    });

    it('reject names that could leave the ticket or are not plain', async () => {
        const { kanban } = await setup();

        for (const name of ['../x', 'a/../b', '/abs', 'a//b', '.', 'a/./b', 'a/', 'with space.md', '']) {
            await expect(kanban.attach('DEV-1', name, bytes('a')), name).rejects.toThrow(InvalidError);
        }
        expect(await kanban.attachments('DEV-1')).toEqual([]);
    });

    it('are limited in size, one by one and for the whole ticket', async () => {
        const { kanban } = await setup((config) => { config.limits = { attachmentBytes: 10, ticketAttachmentBytes: 15 }; });

        await expect(kanban.attach('DEV-1', 'a.md', bytes('x'.repeat(11)))).rejects.toThrow('a.md is 11 bytes, but the most for one attachment is 10');
        await kanban.attach('DEV-1', 'a.md', bytes('x'.repeat(10)));
        await expect(kanban.attach('DEV-1', 'b.md', bytes('x'.repeat(6)))).rejects.toThrow("DEV-1's attachments would be 16 bytes, but the most is 15");
        await kanban.attach('DEV-1', 'b.md', bytes('x'.repeat(5)));
        // replacing one counts its new size, not both
        await kanban.attach('DEV-1', 'a.md', bytes('x'.repeat(10)));

        expect((await kanban.attachments('DEV-1')).map(({ name, bytes }) => [name, bytes])).toEqual([['a.md', 10], ['b.md', 5]]);
    });

    it('stay readable when the ticket is archived, but can no longer change', async () => {
        const { kanban } = await setup();
        await kanban.attach('DEV-1', 'requirements.md', bytes('# Requirements\n'));
        await kanban.move('DEV-1', 'cancelled');
        await kanban.archive(undefined, 0);

        expect((await kanban.ticket('DEV-1')).ticket.archivedAt).not.toBeNull();
        expect((await kanban.attachments('DEV-1')).map(({ name }) => name)).toEqual(['requirements.md']);
        expect(new TextDecoder().decode((await kanban.attachment('DEV-1', 'requirements.md')).bytes)).toBe('# Requirements\n');
        await expect(kanban.attach('DEV-1', 'b.md', bytes('b'))).rejects.toThrow(/archived/);
        await expect(kanban.detach('DEV-1', 'requirements.md')).rejects.toThrow(/archived/);
    });
});

describe('attachment changes', () => {
    it('are logged and raise the version, like any other change', async () => {
        const { kanban } = await setup();
        await kanban.attach('DEV-1', 'spec.md', bytes('# Spec'));
        await kanban.detach('DEV-1', 'spec.md');

        expect((await kanban.ticket('DEV-1')).ticket.version).toBe(3);
        expect((await kanban.log('DEV-1')).slice(1)).toEqual([
            { type: 'attach', name: 'spec.md', bytes: 6, at: expect.any(String) },
            { type: 'detach', name: 'spec.md', at: expect.any(String) },
        ]);
    });

    it('refuse names that would clash once they are files', async () => {
        const { kanban } = await setup();
        await kanban.attach('DEV-1', 'notes', bytes('a'));
        await kanban.attach('DEV-1', 'docs/spec.md', bytes('b'));

        // only the case differs
        await expect(kanban.attach('DEV-1', 'NOTES', bytes('c'))).rejects.toThrow(/only in case/);
        // a file where a folder is, and the other way round
        await expect(kanban.attach('DEV-1', 'notes/1.md', bytes('c'))).rejects.toThrow(/folder of the other/);
        await expect(kanban.attach('DEV-1', 'docs', bytes('c'))).rejects.toThrow(/folder of the other/);
        // too long for a filesystem
        await expect(kanban.attach('DEV-1', 'a'.repeat(256), bytes('c'))).rejects.toThrow(/too long/);
        await expect(kanban.attach('DEV-1', Array.from({ length: 5 }, () => 'b'.repeat(250)).join('/'), bytes('c'))).rejects.toThrow(/too long/);

        expect((await kanban.attachments('DEV-1')).map((info) => info.name)).toEqual(['docs/spec.md', 'notes']);
        // replacing one with the same name is fine
        await kanban.attach('DEV-1', 'notes', bytes('d'));
    });
});

describe('field limits', () => {
    it('keep titles, tags and assignees short', async () => {
        const { kanban } = await setup();

        await expect(kanban.update('DEV-1', { title: 'x'.repeat(201) })).rejects.toThrow(InvalidError);
        await expect(kanban.createTicket('development', { title: 'x'.repeat(201), priority: 1 })).rejects.toThrow(InvalidError);
        await expect(kanban.addTag('DEV-1', 'a'.repeat(65), 'x')).rejects.toThrow(InvalidError);
        await expect(kanban.update('DEV-1', { assignees: Array.from({ length: 21 }, (_, index) => `a${index}`) })).rejects.toThrow(InvalidError);

        for (let index = 0; index < 50; index++) {
            await kanban.addTag('DEV-1', `t${index}`, 'x');
        }
        await expect(kanban.addTag('DEV-1', 't50', 'x')).rejects.toThrow(/at most 50 tags/);
        expect((await kanban.ticket('DEV-1')).ticket.title).toBe('a');
    });
});

describe('details', () => {
    it('has the ticket, its attachments and its log', async () => {
        const { kanban } = await setup();
        await kanban.attach('DEV-1', 'spec.md', bytes('# Spec'));

        const { view, attachments, log } = await kanban.details('DEV-1');
        expect(view).toEqual(await kanban.ticket('DEV-1'));
        expect(attachments.map((info) => info.name)).toEqual(['spec.md']);
        expect(log.map((entry) => entry.type)).toEqual(['create', 'attach']);
    });
});
