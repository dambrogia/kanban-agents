import * as fs from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Board } from '#src/service/board';
import { config } from '#src/service/config';
import { NotFoundError } from '#src/service/errors';
import { linkedIn, tempBoard } from './support/kanban.js';

describe('board', () => {
    it('answers questions about statuses from the config', () => {
        const { board } = tempBoard();

        expect(board.columns().map((column) => column.id)).toEqual(['todo', 'active', 'review', 'complete']);
        expect(board.columnOf('in-progress').id).toBe('active');
        expect([board.isStart('ready'), board.isStart('done')]).toEqual([true, false]);
        expect([board.isEnd('ready'), board.isEnd('done')]).toEqual([false, true]);
        expect([board.canMove('ready', 'in-progress'), board.canMove('ready', 'done')]).toEqual([true, false]);
    });

    it('rejects boards and statuses that are not in the config', () => {
        const { board, configFile } = tempBoard();

        expect(() => new Board('nope', config(configFile))).toThrow(NotFoundError);
        expect(() => board.status('constructor')).toThrow(NotFoundError);
        expect(() => board.canMove('ready', 'nope')).toThrow(NotFoundError);
    });

    it('creates a folder per status, and can run again', () => {
        const { board, dir } = tempBoard();
        board.init();
        board.init();

        expect(fs.readdirSync(join(dir, 'kanban/boards/development/columns/active/statuses'))).toEqual(['in-progress']);
    });
});

describe('creating tickets', () => {
    it('writes the meta, the content and a relative link', () => {
        const { board, dir } = tempBoard();
        const ticket = board.createTicket({ title: 'First', priority: 2, tags: { area: 'api' }, content: '# Hello\n' });
        const root = join(dir, 'kanban/boards/development');

        expect(ticket.id).toBe('DEV-1');
        expect(fs.readFileSync(join(root, 'tickets/DEV-1/ticket.md'), 'utf8')).toBe('# Hello\n');
        expect(JSON.parse(fs.readFileSync(join(root, 'tickets/DEV-1/meta.json'), 'utf8'))).toMatchObject({
            id: 'DEV-1', title: 'First', status: 'backlog', priority: 2, tags: { area: 'api' }, keywords: [], assignees: [], takenAt: null, waitUntil: null, blockedBy: [],
        });
        expect(fs.readlinkSync(join(root, 'columns/todo/statuses/backlog/DEV-1'))).toBe('../../../../tickets/DEV-1');
        expect(fs.readFileSync(join(root, 'columns/todo/statuses/backlog/DEV-1/ticket.md'), 'utf8')).toBe('# Hello\n');
    });

    it('only allows statuses in the start column', () => {
        const { board } = tempBoard();

        expect(board.createTicket({ title: 'a', priority: 1, status: 'ready' }).status).toBe('ready');
        expect(() => board.createTicket({ title: 'b', priority: 1, status: 'done' })).toThrow(/start column/);
    });

    it('does not use up a number on invalid input', () => {
        const { board } = tempBoard();

        expect(() => board.createTicket({ title: 'a', priority: 1.5 })).toThrow(/priority/);
        expect(() => board.createTicket({ title: ' ', priority: 1 })).toThrow(/title/);
        expect(board.createTicket({ title: 'a', priority: 1 }).id).toBe('DEV-1');
    });

    it('does not reuse the number of a ticket that is gone', () => {
        const { board } = tempBoard();
        const ticket = board.createTicket({ title: 'a', priority: 1 });
        fs.rmSync(ticket.path, { recursive: true });

        expect(board.createTicket({ title: 'b', priority: 1 }).id).toBe('DEV-2');
    });
});

describe('finding tickets', () => {
    it('rejects unknown IDs and paths', () => {
        const { board } = tempBoard();
        board.createTicket({ title: 'a', priority: 1 });

        expect(board.ticket('DEV-1').meta.title).toBe('a');
        for (const id of ['DEV-2', 'OPS-1', 'DEV-01', '../tickets/DEV-1']) {
            expect(() => board.ticket(id)).toThrow(NotFoundError);
        }
    });

    it('sorts a status by priority, then oldest', () => {
        const { board } = tempBoard();
        // enough tickets that DEV-10 would sort before DEV-2 as text
        for (const priority of [10, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1]) {
            board.createTicket({ title: 'a', priority });
        }

        expect(board.status('backlog').tickets().map((ticket) => ticket.number)).toEqual([11, 2, 3, 4, 5, 6, 7, 8, 9, 10, 1]);
    });
});

describe('repair', () => {
    it('changes nothing when the links are right', () => {
        const { board } = tempBoard();
        board.createTicket({ title: 'a', priority: 1 });

        expect(board.repair()).toEqual([]);
        expect(linkedIn(board, 'DEV-1')).toEqual(['backlog']);
    });

    it('trusts the meta after a crash between writing it and moving the link', () => {
        const { board } = tempBoard();
        const ticket = board.createTicket({ title: 'a', priority: 1 });
        const meta = board.files.meta(ticket.path);
        fs.writeFileSync(meta, JSON.stringify({ ...ticket.meta, status: 'ready' }));

        // not listed under the wrong status in the meantime
        expect(board.status('backlog').tickets()).toEqual([]);
        expect(board.repair()).toEqual(['DEV-1']);
        expect(linkedIn(board, 'DEV-1')).toEqual(['ready']);
    });

    it('restores missing links and removes links to missing tickets', () => {
        const { board } = tempBoard();
        const [first, second] = [1, 2].map((priority) => board.createTicket({ title: 'a', priority }));
        fs.unlinkSync(join(board.status('backlog').path, first!.id));
        fs.rmSync(second!.path, { recursive: true });

        expect(board.repair()).toEqual(['DEV-1', 'DEV-2']);
        expect(linkedIn(board, 'DEV-1')).toEqual(['backlog']);
        expect(linkedIn(board, 'DEV-2')).toEqual([]);
    });
});
