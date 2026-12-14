import * as fs from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConflictError, MoveError, NotFoundError } from '#src/service/errors';
import { linkedIn, tempBoard } from './support/kanban.js';

function setup() {
    const { board } = tempBoard();
    const ticket = board.createTicket({ title: 'a', priority: 3, status: 'ready', content: 'body' });

    return { board, ticket };
}

describe('moving', () => {
    it('updates the meta and the link, and leaves the ticket in place', () => {
        const { board, ticket } = setup();
        const path = ticket.path;
        ticket.move('in-progress', { author: 'agent-1', comment: 'starting' });
        ticket.move('in-review');

        const saved = board.ticket('DEV-1');
        expect(saved.meta).toEqual(ticket.meta);
        expect(saved.status).toBe('in-review');
        expect(saved.log()).toEqual([
            { type: 'move', from: 'ready', to: 'in-progress', at: expect.any(String), author: 'agent-1', comment: 'starting' },
            { type: 'move', from: 'in-progress', to: 'in-review', at: saved.meta.updatedAt },
        ]);
        expect(saved.path).toBe(path);
        expect(saved.content()).toBe('body');
        expect(linkedIn(board, 'DEV-1')).toEqual(['in-review']);
        expect(fs.realpathSync(join(board.status('in-review').path, 'DEV-1'))).toBe(fs.realpathSync(path));
    });

    it('rejects a move the edges do not allow, and says what is allowed', () => {
        const { board, ticket } = setup();

        expect(() => ticket.move('done')).toThrow(MoveError);
        expect(() => ticket.move('done')).toThrow('DEV-1: ready -> done is not allowed; allowed: backlog, in-progress, cancelled');
        expect(board.ticket('DEV-1').meta).toEqual(ticket.meta);
        expect(linkedIn(board, 'DEV-1')).toEqual(['ready']);
    });

    it('recreates the link if it went missing', () => {
        const { board, ticket } = setup();
        fs.unlinkSync(join(board.status('ready').path, 'DEV-1'));
        ticket.move('in-progress');

        expect(linkedIn(board, 'DEV-1')).toEqual(['in-progress']);
    });

    it('fails if someone else moved the ticket first', () => {
        const { board, ticket } = setup();
        board.ticket('DEV-1').move('in-progress');

        // allowed from both ready and in-progress, so only the conflict check can stop it
        expect(() => ticket.move('cancelled')).toThrow(ConflictError);
        expect(() => ticket.update({ priority: 1 })).toThrow(ConflictError);
        expect(board.ticket('DEV-1').status).toBe('in-progress');
    });

    it('fails if the ticket is gone', () => {
        const { ticket } = setup();
        fs.rmSync(ticket.path, { recursive: true });

        expect(() => ticket.move('in-progress')).toThrow(NotFoundError);
    });
});

describe('updating', () => {
    it('keeps fields that someone else changed', () => {
        const { board, ticket } = setup();
        board.ticket('DEV-1').update({ title: 'b' });
        ticket.update({ priority: 1, content: 'new' });

        expect(board.ticket('DEV-1').meta).toMatchObject({ title: 'b', priority: 1 });
        expect(ticket.content()).toBe('new');
    });

    it('writes nothing if a field is invalid', () => {
        const { board, ticket } = setup();

        expect(() => ticket.update({ priority: 0, content: 'new' })).toThrow(/priority/);
        expect(board.ticket('DEV-1').meta.priority).toBe(3);
        expect(ticket.content()).toBe('body');
    });
});

describe('comments and reasons', () => {
    it('are limited to 2000 characters, and nothing is written past that', () => {
        const { board, ticket } = setup();
        const long = 'x'.repeat(2001);

        expect(() => ticket.comment('a', long)).toThrow('The comment is 2001 characters, but the most is 2000');
        expect(() => ticket.move('in-progress', { comment: long })).toThrow(/The comment is/);
        expect(() => ticket.block({ reason: long })).toThrow(/The reason is/);
        expect(board.ticket('DEV-1').meta).toEqual(ticket.meta);
        expect(board.ticket('DEV-1').status).toBe('ready');
        expect(ticket.log()).toEqual([]);

        ticket.comment('a', long.slice(1));
        expect(ticket.log()).toHaveLength(1);
    });
});

describe('meta.json', () => {
    it('loads tickets from before waitUntil and keywords existed', () => {
        const { board, ticket } = setup();
        const { waitUntil, keywords, ...old } = ticket.meta;
        fs.writeFileSync(join(ticket.path, 'meta.json'), JSON.stringify(old));

        expect(board.ticket('DEV-1').meta).toMatchObject({ waitUntil: null, keywords: [] });
    });

    it('rejects unknown fields, naming the file', () => {
        const { board, ticket } = setup();
        const file = join(ticket.path, 'meta.json');
        fs.writeFileSync(file, JSON.stringify({ ...ticket.meta, extra: 1 }));

        expect(() => board.ticket('DEV-1')).toThrow(`Invalid ticket meta ${file}`);
    });
});

describe('attachments', () => {
    it('lists the files in its attachments folder, also in subfolders, and keeps them when archived', () => {
        const { board } = tempBoard();
        const ticket = board.createTicket({ title: 'a', priority: 1 });
        expect(ticket.attachments()).toEqual([]);

        fs.writeFileSync(join(ticket.attachmentsPath, 'requirements.md'), '# Requirements\n');
        fs.mkdirSync(join(ticket.attachmentsPath, 'mocks'));
        fs.writeFileSync(join(ticket.attachmentsPath, 'mocks', 'home.png'), 'png');
        expect(ticket.attachments()).toEqual([
            { name: 'mocks/home.png', path: join(ticket.attachmentsPath, 'mocks/home.png'), bytes: 3, updatedAt: expect.any(String) },
            { name: 'requirements.md', path: join(ticket.attachmentsPath, 'requirements.md'), bytes: 15, updatedAt: expect.any(String) },
        ]);

        ticket.move('cancelled');
        board.archive(0);
        const archived = board.ticket('DEV-1');
        expect(archived.archived).toBe(true);
        expect(archived.attachments().map((attachment) => attachment.name)).toEqual(['mocks/home.png', 'requirements.md']);
        expect(fs.readFileSync(join(archived.attachmentsPath, 'requirements.md'), 'utf8')).toBe('# Requirements\n');
    });

    it('has none for tickets from before attachments existed', () => {
        const { board } = tempBoard();
        const ticket = board.createTicket({ title: 'a', priority: 1 });
        fs.rmdirSync(ticket.attachmentsPath);

        expect(ticket.attachments()).toEqual([]);
    });
});
