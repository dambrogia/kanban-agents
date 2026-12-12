import * as fs from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Board } from '#src/service/board';
import { validateConfig } from '#src/service/config';
import { buildIndex, PARTITION_SIZE, search, terms } from '#src/service/search';
import { exampleConfig, tempBoard } from './support/kanban.js';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-15T12:00:00.000Z') }); });
afterEach(() => { vi.useRealTimers(); });

const create = (board: Board, ...keywords: string[]) => board.createTicket({ title: 'a', priority: 1, keywords });
const found = (board: Board, ...keywords: string[]) => search(board, keywords, 20).tickets.map((ticket) => ticket.id);
const index = (board: Board, partition = 1) => fs.readFileSync(board.files.searchPartition({ prefix: board.prefix, partition }), 'utf8');

describe('keywords', () => {
    it('are lowercased, without duplicates, and only plain characters', () => {
        const { board } = tempBoard();

        expect(create(board, ' Login', 'login', 'sign-up').meta.keywords).toEqual(['login', 'sign-up']);
        for (const keyword of ['two words', 'a,b', 'a|b', '-a', '']) {
            expect(() => create(board, keyword)).toThrow(/keywords/);
        }
    });
});

describe('search', () => {
    it('finds tickets with any of the keywords, newest first', () => {
        const { board } = tempBoard();
        create(board, 'login', 'auth');
        create(board, 'docs');
        create(board, 'login');
        create(board);

        expect(found(board, 'login')).toEqual(['DEV-3', 'DEV-1']);
        expect(found(board, 'auth', 'docs', 'login')).toEqual(['DEV-3', 'DEV-2', 'DEV-1']);
        expect(search(board, ['login'], 1)).toMatchObject({ total: 2, tickets: [{ id: 'DEV-3' }] });
    });

    it('only matches whole keywords', () => {
        const { board } = tempBoard();
        create(board, 'authentication', 'pre-auth');

        expect(found(board, 'auth')).toEqual([]);
        // nor the ID in the same line
        expect(found(board, 'dev-1')).toEqual([]);
    });

    it('finds nothing on a board without an index', () => {
        const { board } = tempBoard();

        expect(search(board, ['login'], 20)).toEqual({ total: 0, tickets: [] });
        expect(terms([board])).toEqual([]);
    });

    it('follows changes to the keywords, and leaves the index alone otherwise', () => {
        const { board } = tempBoard();
        const ticket = create(board, 'login');
        create(board, 'login');
        ticket.removeKeywords(['login']);
        ticket.addKeywords(['auth']);
        expect([found(board, 'login'), found(board, 'auth')]).toEqual([['DEV-2'], ['DEV-1']]);

        const { mtimeMs, ino } = fs.statSync(board.files.searchPartition({ prefix: 'DEV', partition: 1 }));
        ticket.move('ready');
        ticket.update({ title: 'b' });
        expect(fs.statSync(board.files.searchPartition({ prefix: 'DEV', partition: 1 }))).toMatchObject({ mtimeMs, ino });

        ticket.removeKeywords(['auth']);
        expect(index(board)).toBe('DEV-2,|login|\n');
    });

    it('includes archived tickets', () => {
        const { board } = tempBoard();
        create(board, 'login').move('cancelled');
        vi.setSystemTime(Date.now() + 30 * 24 * 3_600_000);
        board.archive(30);

        expect(search(board, ['login'], 20)).toMatchObject({ total: 1, tickets: [{ id: 'DEV-1', archived: true }] });
    });

    it('spreads tickets over files by number', () => {
        const { board } = tempBoard();
        create(board, 'login');
        fs.writeFileSync(board.files.counter({ board: board.id }), String(PARTITION_SIZE - 1));
        create(board, 'login');
        create(board, 'login');

        expect(fs.readdirSync(board.files.search()).sort()).toEqual(['tickets-DEV-000001.csv', 'tickets-DEV-000002.csv']);
        expect(index(board, 2)).toBe(`DEV-${PARTITION_SIZE + 1},|login|\n`);
        expect(found(board, 'login')).toEqual([`DEV-${PARTITION_SIZE + 1}`, `DEV-${PARTITION_SIZE}`, 'DEV-1']);
    });

    it('keeps boards apart', () => {
        const { dir } = tempBoard();
        const value = exampleConfig();
        value.root = join(dir, 'kanban');
        value.boards.support = { ...value.boards.development, id: 'support', prefix: 'SUP' };
        const boards = Board.all(validateConfig(value)) as [Board, Board];
        create(boards[0], 'login');
        create(boards[1], 'login', 'refund');

        expect(boards.map((board) => found(board, 'login'))).toEqual([['DEV-1'], ['SUP-1']]);
        expect(terms(boards)).toEqual([{ term: 'login', tickets: 2 }, { term: 'refund', tickets: 1 }]);
        expect(terms([boards[0]], 'ref')).toEqual([]);
    });
});

describe('terms', () => {
    it('lists the most used first, and can be limited to some text', () => {
        const { board } = tempBoard();
        create(board, 'sign-up', 'login');
        create(board, 'sign-up', 'sign-in');

        expect(terms([board]).map(({ term }) => term)).toEqual(['sign-up', 'login', 'sign-in']);
        expect(terms([board], 'sign')).toEqual([{ term: 'sign-up', tickets: 2 }, { term: 'sign-in', tickets: 1 }]);
    });
});

describe('build', () => {
    it('restores a lost or wrong index, including archived tickets', () => {
        const { board } = tempBoard();
        create(board, 'old').move('cancelled');
        vi.setSystemTime(Date.now() + 30 * 24 * 3_600_000);
        board.archive(30);
        create(board, 'login');
        create(board);
        const expected = 'DEV-1,|old|\nDEV-2,|login|\n';

        fs.rmSync(board.files.search(), { recursive: true });
        expect(buildIndex(board)).toBe(2);
        expect(index(board).split('\n').sort()).toEqual(expected.split('\n').sort());

        fs.writeFileSync(board.files.searchPartition({ prefix: 'DEV', partition: 1 }), 'DEV-2,|wrong|\nDEV-9,|gone|\nnonsense');
        fs.writeFileSync(board.files.searchPartition({ prefix: 'DEV', partition: 2 }), 'DEV-25001,|gone|\n');
        buildIndex(board);
        expect(index(board).split('\n').sort()).toEqual(expected.split('\n').sort());
        expect(index(board, 2)).toBe('');
    });

    it('keeps changes that are made while it reads the tickets', () => {
        const { board } = tempBoard();
        const [changed, cleared] = [create(board, 'old'), create(board, 'old')];
        create(board, 'same');

        // the last ticket is read after the first two, so change those at that moment
        const ticketAt = board.ticketAt.bind(board);
        const spy = vi.spyOn(board, 'ticketAt').mockImplementation((path) => {
            const ticket = ticketAt(path);

            if (path.endsWith('DEV-3')) {
                spy.mockRestore();
                changed.removeKeywords(['old']);
                changed.addKeywords(['new']);
                cleared.removeKeywords(['old']);
                create(board, 'added');
            }

            return ticket;
        });
        buildIndex(board);

        expect(index(board).split('\n').sort()).toEqual(['', 'DEV-1,|new|', 'DEV-3,|same|', 'DEV-4,|added|']);
    });
});
