import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { describe, expect, inject, it, onTestFinished } from 'vitest';
import postgres from 'postgres';
import { parseSearch, type Ticket } from '@kanban-agents/core';
import { PostgresStorage } from '#src/postgres/storage';
import { backend, tempStorage } from './support/kanban.js';

const AT = '2026-06-15T12:00:00.000Z';

const ticket = (id: string, changes: Partial<Ticket> = {}): Ticket => ({
    id, board: 'development', title: 'Fix login', status: 'ready', priority: 2, tags: {}, assignees: [], takenAt: null, waitUntil: null,
    blockedBy: [], hold: null, pendingMove: null, visits: { ready: 1 }, content: '', version: 1, createdBy: null, createdByToken: null,
    createdAt: AT, updatedAt: AT, archivedAt: null, ...changes,
});

/** Another storage on the same database, as another process would have. */
function open(url: string): PostgresStorage {
    const storage = new PostgresStorage(url);
    onTestFinished(() => storage.close());
    return storage;
}

describe.runIf(backend === 'postgres')('postgres', () => {
    it('runs writers of several storages on one database one at a time', async () => {
        const { storage, database } = await tempStorage();
        await storage.transaction((tx) => tx.insert(ticket('DEV-1'), []));
        const storages = [storage, open(database), open(database)];

        // each reads the version and writes the next one: interleaved, two would read the same version and one would fail
        const bump = (index: number) => storages[index % storages.length]!.transaction(async (tx) => {
            const current = (await tx.ticket('DEV-1'))!;
            await new Promise((resolve) => setTimeout(resolve, 1));
            await tx.update({ ...current, version: current.version + 1 }, current.version, []);
        });
        await Promise.all(Array.from({ length: 30 }, (_, index) => bump(index)));

        expect((await storage.transaction((tx) => tx.ticket('DEV-1')))!.version).toBe(31);
    });

    it('shows a read-only transaction one state throughout', async () => {
        const { storage, database } = await tempStorage();
        const other = open(database);
        await storage.transaction((tx) => tx.insert(ticket('DEV-1'), []));

        const seen = await storage.transaction(async (tx) => {
            const before = (await tx.ticket('DEV-1'))!.version;
            await other.transaction(async (write) => { await write.update(ticket('DEV-1', { title: 'Changed' }), 1, []); });
            const after = await tx.ticket('DEV-1');
            return [before, after!.version, after!.title];
        }, { readonly: true });

        expect(seen).toEqual([1, 1, 'Fix login']);
        expect(await storage.transaction((tx) => tx.ticket('DEV-1'))).toMatchObject({ version: 2, title: 'Changed' });
    });

    it("doesn't keep readers out while a writer holds the lock", async () => {
        const { storage, database } = await tempStorage();
        const other = open(database);
        await storage.transaction((tx) => tx.insert(ticket('DEV-1'), []));

        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        let locked!: () => void;
        const isLocked = new Promise<void>((resolve) => { locked = resolve; });
        const writer = other.transaction(async () => {
            locked();
            await held;
        });
        await isLocked;

        // a second writer waits for the first, a reader doesn't
        let written = false;
        const second = storage.transaction(async (tx) => { await tx.nextNumber('DEV'); written = true; });
        expect((await storage.transaction((tx) => tx.ticket('DEV-1'), { readonly: true }))?.id).toBe('DEV-1');
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(written).toBe(false);

        release();
        await writer;
        await second;
        expect(written).toBe(true);
    });

    it('applies each migration once when several processes open a new database at once', async () => {
        const admin = postgres(inject('postgresUrl'), { max: 1, onnotice: () => {} });
        const name = `kanban_test_${randomBytes(6).toString('hex')}`;
        await admin.unsafe(`CREATE DATABASE ${name}`);
        onTestFinished(async () => {
            await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
            await admin.end();
        });
        const url = new URL(inject('postgresUrl'));
        url.pathname = `/${name}`;

        const storages = Array.from({ length: 4 }, () => open(url.toString()));
        await Promise.all(storages.map((storage, index) => storage.transaction((tx) => tx.nextNumber(`P${index}`))));

        const journal = JSON.parse(fs.readFileSync(new URL('../migrations/postgres/meta/_journal.json', import.meta.url), 'utf8')) as { entries: unknown[] };
        const sql = postgres(url.toString(), { max: 1 });
        const applied = await sql<{ idx: number }[]>`SELECT idx FROM kanban_migrations ORDER BY idx`;
        await sql.end();

        expect(applied.map((row) => row.idx)).toEqual(journal.entries.map((_, index) => index));
    });

    it('searches the start of a text attachment too large to index whole, without failing the write', async () => {
        const { storage } = await tempStorage();
        const text = `opening ${'filler '.repeat(60_000)}closing`;

        await storage.transaction(async (tx) => {
            await tx.insert(ticket('DEV-1'), []);
            await tx.putAttachment('DEV-1', 'big.md', new TextEncoder().encode(text), AT);
        });
        const ids = async (query: string) => (await storage.transaction((tx) => tx.search(parseSearch(query), { limit: 10 }))).hits.map((hit) => hit.id);

        expect(text.length).toBeGreaterThan(300_000);
        expect(await ids('opening')).toEqual(['DEV-1']);
        // past the cap
        expect(await ids('closing')).toEqual([]);
    });
});
