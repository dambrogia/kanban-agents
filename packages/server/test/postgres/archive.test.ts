import { join } from 'node:path';
import { describe, expect, inject, it, onTestFinished, vi } from 'vitest';
import { MANIFEST } from '@kanban-agents/api';
import { createTestDatabase } from '@kanban-agents/store/testing';
import { differences, harness, roundTrip, tempDir } from '../support/archive.js';

// these start servers on two stores and move whole exports, which takes more than 5 s on a busy machine
vi.setConfig({ testTimeout: 60_000 });

/** A new database on the test postgres, dropped after the test. */
async function database(): Promise<string> {
    const created = await createTestDatabase(inject('postgres'));
    onTestFinished(() => created.drop());
    return created.url;
}

const sqlite = () => join(tempDir(), 'kanban.db');

describe('export and import on postgres', () => {
    it('restores everything into an empty server, without the run that held a ticket', async () => {
        const { target } = await roundTrip(await database(), await database());

        expect((await target.call(target.human, 'GET', '/tickets/DEV-1')).body).toMatchObject({ hold: null, pendingMove: null, takenAt: null });
        expect((await target.call(target.human, 'POST', '/tickets', { board: 'DEV', title: 'Next', priority: 2 })).body.id).toBe('DEV-4');
    });

    it('moves a server from sqlite to postgres and back', async () => {
        const { target: onPostgres, exported } = await roundTrip(sqlite(), await database());
        const fromPostgres = await onPostgres.exportTar();

        const back = await harness(sqlite());
        expect((await back.importTar(fromPostgres.bytes)).status).toBe(200);
        const again = await back.exportTar();

        expect(await differences(exported, fromPostgres.bytes)).toEqual([MANIFEST, 'tickets/DEV-1/ticket.json', 'tokens.json']);
        // the tokens of the postgres server came along, and nothing else changed
        expect(await differences(fromPostgres.bytes, again.bytes)).toEqual([MANIFEST, 'tokens.json']);
    });

    it('refuses a server that isn\'t empty, and leaves an empty one empty after a bad import', async () => {
        const target = await harness(await database());
        const { exported } = await roundTrip(sqlite(), sqlite());

        expect((await target.importTar(exported.subarray(0, exported.length - 3000))).status).toBe(400);
        expect((await target.call(target.human, 'GET', '/admin/config')).body).toBeNull();
        expect((await target.importTar(exported)).status).toBe(200);
        expect(await target.importTar(exported)).toMatchObject({ status: 409, body: { code: 5 } });
    });
});
