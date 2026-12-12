import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { Board } from '#src/service/board';
import { terms } from '#src/service/search';
import { linkedIn, tempBoard, tempBoards } from './support/kanban.js';

const PROCESSES = 8;
const script = fileURLToPath(new URL('./support/race.mjs', import.meta.url));

const fill = (board: Board) => {
    for (let i = 0; i < PROCESSES; i++) {
        board.createTicket({ title: 'a', priority: 1 });
    }
};

async function race(configFile: string, ...args: string[]): Promise<unknown[]> {
    const startAt = String(Date.now() + 1500);
    const runs = Array.from({ length: PROCESSES }, (_, index) => promisify(execFile)(
        process.execPath, [script, configFile, startAt, String(index + 1), ...args]
    ));

    return (await Promise.all(runs)).map(({ stdout }) => JSON.parse(stdout));
}

describe('several processes at once', { timeout: 30_000 }, () => {
    it('lets only one of them move a ticket', async () => {
        const { board, configFile } = tempBoard();
        board.createTicket({ title: 'a', priority: 1, status: 'ready' });

        const results = await race(configFile, 'move', 'DEV-1', 'in-progress');

        expect(results.filter((result) => result === 'moved')).toHaveLength(1);
        expect(results.filter((result) => result === 'ConflictError')).toHaveLength(PROCESSES - 1);
        expect(board.ticket('DEV-1').log()).toHaveLength(1);
        expect(linkedIn(board, 'DEV-1')).toEqual(['in-progress']);
    });

    it('never pops the same ticket twice', async () => {
        const { board, configFile } = tempBoard();
        for (let i = 0; i < PROCESSES - 1; i++) {
            board.createTicket({ title: 'a', priority: 1 });
        }

        const results = await race(configFile, 'pop');

        // one process too many, so exactly one comes back empty
        expect(new Set(results).size).toBe(PROCESSES);
        expect(results.filter((result) => result === null)).toHaveLength(1);
        expect(board.activity().filter((entry) => entry.pulled)).toHaveLength(PROCESSES - 1);
    });

    it('never goes over a WIP limit', async () => {
        const { board, configFile } = tempBoard();
        for (let i = 0; i < PROCESSES; i++) {
            board.createTicket({ title: 'a', priority: 1, status: 'ready' });
        }

        const results = await race(configFile, 'start');

        expect(results.filter((result) => result === 'started')).toHaveLength(3);
        expect(results.filter((result) => result === 'WipLimitError')).toHaveLength(PROCESSES - 3);
        expect(board.wip()).toBe(3);
    });

    it('never loses keywords, even while the index is rebuilt', async () => {
        const { board, configFile } = tempBoard();

        expect(await race(configFile, 'keywords', '15')).toEqual(Array(PROCESSES).fill('done'));

        expect(terms([board])).toEqual([
            { term: 'race', tickets: (PROCESSES - 1) * 15 },
            ...Array.from({ length: PROCESSES - 1 }, (_, index) => ({ term: `p${index + 2}`, tickets: 15 })),
        ]);
    });

    it('keeps every tag when several are added at once', async () => {
        const { board, configFile } = tempBoard();
        board.createTicket({ title: 'a', priority: 1 });

        expect(await race(configFile, 'tag')).toEqual(Array(PROCESSES).fill('tagged'));
        expect(Object.keys(board.ticket('DEV-1').meta.tags).sort())
            .toEqual(Array.from({ length: PROCESSES }, (_, index) => `p${index + 1}`).sort());
    });

    it('never takes more than the limit', async () => {
        const { board, configFile } = tempBoard();
        for (let i = 0; i < PROCESSES; i++) {
            board.createTicket({ title: 'a', priority: 1 });
        }

        const results = await race(configFile, 'pop', '2');

        expect(results.filter((result) => result !== null)).toHaveLength(2);
        expect(board.taken()).toHaveLength(2);
    });

    it('keeps each group of boards at its own limit', async () => {
        const { boards, configFile } = tempBoards();
        boards.forEach((board) => fill(board));

        await race(configFile, 'pop-boards', 'DEV,SUP:2', 'OPS:1');
        const [dev, sup, ops] = boards.map((board) => board.taken().length) as [number, number, number];

        expect([dev + sup, ops]).toEqual([2, 1]);
    });

    it('lets groups that share a board finish, within their limits together', async () => {
        // a pop only checks its own group, so taking from SUP also uses up room in the other group
        const { boards, configFile } = tempBoards();
        boards.forEach((board) => fill(board));

        const results = await race(configFile, 'pop-boards', 'DEV,SUP:2', 'SUP,OPS:2');
        const taken = boards.reduce((sum, board) => sum + board.taken().length, 0);

        expect(taken).toBeGreaterThanOrEqual(2);
        expect(taken).toBeLessThanOrEqual(4);
        expect(results.filter((result) => result !== null)).toHaveLength(taken);
    });

    it('never forms a loop of blockers', async () => {
        const { board, configFile } = tempBoard();
        for (let i = 0; i < PROCESSES; i++) {
            board.createTicket({ title: 'a', priority: 1 });
        }

        const results = await race(configFile, 'block', String(PROCESSES));

        // each is blocked by the next and the last by the first, so one has to be refused
        expect(results.filter((result) => result === 'Error')).toHaveLength(1);
        expect(board.blocked()).toHaveLength(PROCESSES - 1);
    });

    it('never hands out the same ID twice', async () => {
        const { board, configFile } = tempBoard();
        const ids = (await race(configFile, 'create', '10')).flat();

        expect(new Set(ids).size).toBe(PROCESSES * 10);
        expect(board.status('backlog').tickets()).toHaveLength(PROCESSES * 10);
        expect(fs.readdirSync(board.files.locks({ board: board.id }))).toEqual([]);
    });
});
