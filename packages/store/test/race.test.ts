import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { Kanban } from '@kanban-agents/core';
import { tempBoards, tempKanban } from './support/kanban.js';

const PROCESSES = 8;
const script = fileURLToPath(new URL('./support/race.mjs', import.meta.url));

async function fill(kanban: Kanban, board: string, count = PROCESSES, status?: string) {
    for (let i = 0; i < count; i++) {
        await kanban.createTicket(board, { title: 'a', priority: 1, status });
    }
}

async function race(configFile: string, ...args: string[]): Promise<unknown[]> {
    const startAt = String(Date.now() + 1500);
    const runs = Array.from({ length: PROCESSES }, (_, index) => promisify(execFile)(
        process.execPath, [script, configFile, startAt, String(index + 1), ...args]
    ));

    return (await Promise.all(runs)).map(({ stdout }) => JSON.parse(stdout));
}

const taken = async (kanban: Kanban, board: string) => (await kanban.columns(board))
    .flatMap((column) => column.tickets).filter(({ ticket }) => ticket.takenAt !== null).length;

describe('several processes at once', { timeout: 30_000 }, () => {
    it('lets only one of them move a ticket', async () => {
        const { kanban, configFile } = await tempKanban();
        await fill(kanban, 'DEV', 1, 'ready');

        const results = await race(configFile, 'move', 'DEV-1', 'in-progress');

        expect(results.filter((result) => result === 'moved')).toHaveLength(1);
        expect(results.filter((result) => result === 'ConflictError')).toHaveLength(PROCESSES - 1);
        expect((await kanban.log('DEV-1')).map((entry) => entry.type)).toEqual(['create', 'move']);
        expect((await kanban.ticket('DEV-1')).ticket.status).toBe('in-progress');
    });

    it('never pops the same ticket twice', async () => {
        const { kanban, configFile } = await tempKanban();
        await fill(kanban, 'DEV', PROCESSES - 1);

        const results = await race(configFile, 'pop');

        // one process too many, so exactly one comes back empty
        expect(new Set(results).size).toBe(PROCESSES);
        expect(results.filter((result) => result === null)).toHaveLength(1);
        expect((await kanban.activity('DEV')).filter((entry) => entry.pulled)).toHaveLength(PROCESSES - 1);
    });

    it('never goes over a WIP limit', async () => {
        const { kanban, configFile } = await tempKanban();
        await fill(kanban, 'DEV', PROCESSES, 'ready');

        const results = await race(configFile, 'start');

        expect(results.filter((result) => result === 'started')).toHaveLength(3);
        expect(results.filter((result) => result === 'WipLimitError')).toHaveLength(PROCESSES - 3);
        expect(await kanban.wip('DEV')).toBe(3);
    });

    it('finds every ticket created at once by its words and tags', async () => {
        const { kanban, configFile } = await tempKanban();

        expect(await race(configFile, 'tagged', '15')).toEqual(Array(PROCESSES).fill('done'));

        expect((await kanban.search('race')).total).toBe(PROCESSES * 15);
        for (let process = 1; process <= PROCESSES; process++) {
            expect((await kanban.search(`p${process}`)).total).toBe(15);
        }
    });

    it('keeps every tag when several are added at once', async () => {
        const { kanban, configFile } = await tempKanban();
        await fill(kanban, 'DEV', 1);

        expect(await race(configFile, 'tag')).toEqual(Array(PROCESSES).fill('tagged'));
        expect(Object.keys((await kanban.ticket('DEV-1')).ticket.tags).sort())
            .toEqual(Array.from({ length: PROCESSES }, (_, index) => `p${index + 1}`).sort());
    });

    it('never takes more than the limit', async () => {
        const { kanban, configFile } = await tempKanban();
        await fill(kanban, 'DEV');

        const results = await race(configFile, 'pop', '2');

        expect(results.filter((result) => result !== null)).toHaveLength(2);
        expect(await taken(kanban, 'DEV')).toBe(2);
    });

    it('keeps each group of boards at its own limit', async () => {
        const { kanban, configFile } = await tempBoards();
        for (const board of ['DEV', 'SUP', 'OPS']) {
            await fill(kanban, board);
        }

        await race(configFile, 'pop-boards', 'DEV,SUP:2', 'OPS:1');

        expect([await taken(kanban, 'DEV') + await taken(kanban, 'SUP'), await taken(kanban, 'OPS')]).toEqual([2, 1]);
    });

    it('lets groups that share a board finish, within their limits together', async () => {
        // a pop only checks its own group, so taking from SUP also uses up room in the other group
        const { kanban, configFile } = await tempBoards();
        for (const board of ['DEV', 'SUP', 'OPS']) {
            await fill(kanban, board);
        }

        const results = await race(configFile, 'pop-boards', 'DEV,SUP:2', 'SUP,OPS:2');
        const total = await taken(kanban, 'DEV') + await taken(kanban, 'SUP') + await taken(kanban, 'OPS');

        expect(total).toBeGreaterThanOrEqual(2);
        expect(total).toBeLessThanOrEqual(4);
        expect(results.filter((result) => result !== null)).toHaveLength(total);
    });

    it('never forms a loop of blockers', async () => {
        const { kanban, configFile } = await tempKanban();
        await fill(kanban, 'DEV');

        const results = await race(configFile, 'block', String(PROCESSES));

        // each is blocked by the next and the last by the first, so one has to be refused
        expect(results.filter((result) => result === 'InvalidError')).toHaveLength(1);
        expect(await kanban.blocked('DEV')).toHaveLength(PROCESSES - 1);
    });

    it('never hands out the same ID twice', async () => {
        const { kanban, configFile } = await tempKanban();
        const ids = (await race(configFile, 'create', '10')).flat();

        expect(new Set(ids).size).toBe(PROCESSES * 10);
        expect((await kanban.columns('DEV'))[0]!.tickets).toHaveLength(PROCESSES * 10);
    });
});
