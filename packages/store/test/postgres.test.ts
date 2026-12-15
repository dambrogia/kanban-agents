import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { describe, expect, inject, it, onTestFinished } from 'vitest';
import postgres from 'postgres';
import { InvalidError, parseSearch, type Ticket } from '@kanban-agents/core';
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
        const admin = postgres(inject('postgres').url, { max: 1, onnotice: () => {} });
        const name = `kanban_test_${randomBytes(6).toString('hex')}`;
        await admin.unsafe(`CREATE DATABASE ${name}`);
        onTestFinished(async () => {
            await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
            await admin.end();
        });
        const url = new URL(inject('postgres').url);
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

    it('tries the migrations again after a first transaction failed, such as while the database was missing', async () => {
        const name = `kanban_test_${randomBytes(6).toString('hex')}`;
        const url = new URL(inject('postgres').url);
        url.pathname = `/${name}`;
        const storage = open(url.toString());

        await expect(storage.transaction((tx) => tx.nextNumber('DEV'))).rejects.toThrow(/does not exist/);

        const admin = postgres(inject('postgres').url, { max: 1, onnotice: () => {} });
        await admin.unsafe(`CREATE DATABASE ${name}`);
        onTestFinished(async () => {
            await storage.close();
            await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
            await admin.end();
        });

        expect(await storage.transaction((tx) => tx.nextNumber('DEV'))).toBe(1);
    });

    it('ignores case in any script on a database whose locale only knows ASCII', async () => {
        const name = `kanban_test_${randomBytes(6).toString('hex')}`;
        const admin = postgres(inject('postgres').url, { max: 1, onnotice: () => {} });
        await admin.unsafe(`CREATE DATABASE ${name} TEMPLATE template0 LOCALE_PROVIDER libc LOCALE 'C'`);
        const url = new URL(inject('postgres').url);
        url.pathname = `/${name}`;
        const storage = new PostgresStorage(url.toString());
        onTestFinished(async () => {
            await storage.close();
            await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
            await admin.end();
        });

        await storage.transaction(async (tx) => {
            await tx.insert(ticket('DEV-1', { title: 'Привет мир' }), []);
            await tx.insert(ticket('DEV-2', { title: 'ǅemal' }), []);
        });
        const ids = async (query: string) => (await storage.transaction((tx) => tx.search(parseSearch(query), { limit: 10 }))).hits.map((hit) => hit.id);

        expect(await ids('привет')).toEqual(['DEV-1']);
        expect(await ids('ПРИВЕТ')).toEqual(['DEV-1']);
        expect(await ids('ǆemal')).toEqual(['DEV-2']);
        expect(await ids('ǄEMAL')).toEqual(['DEV-2']);
    });

    it('refuses an ID or a name with a NUL that is only looked up, as the caller\'s mistake', async () => {
        const { storage } = await tempStorage();
        await storage.transaction((tx) => tx.insert(ticket('DEV-1'), []));

        await expect(storage.transaction((tx) => tx.ticket('DEV\0-1'))).rejects.toThrow(InvalidError);
        await expect(storage.transaction((tx) => tx.attachment('DEV-1', 'a\0b'))).rejects.toThrow(InvalidError);
        await expect(storage.transaction((tx) => tx.deleteAttachment('DEV-1', 'a\0b'))).rejects.toThrow(InvalidError);
        // and the store still works
        expect((await storage.transaction((tx) => tx.ticket('DEV-1')))?.id).toBe('DEV-1');
    });

    it('stops searching a ticket\'s words at 300 000 characters: title, then markdown and tags, then attachments', async () => {
        const { storage } = await tempStorage();
        const content = `opening ${'filler '.repeat(30_000)}middle ${'filler '.repeat(20_000)}closing`;

        await storage.transaction(async (tx) => {
            await tx.insert(ticket('DEV-1', { title: 'headline', content, tags: { area: 'tagword' } }), []);
            await tx.putAttachment('DEV-1', 'notes.md', new TextEncoder().encode('attachedword'), AT);
        });
        const ids = async (query: string) => (await storage.transaction((tx) => tx.search(parseSearch(query), { limit: 10 }))).hits.map((hit) => hit.id);

        expect(await ids('headline')).toEqual(['DEV-1']);
        expect(await ids('opening')).toEqual(['DEV-1']);
        // about 210 000 characters of words before it, and 350 000 before the last word
        expect(await ids('middle')).toEqual(['DEV-1']);
        expect(await ids('closing')).toEqual([]);
        expect(await ids('tagword')).toEqual([]);
        expect(await ids('attachedword')).toEqual([]);
    });
});

describe('documented differences between the stores', () => {
    it('finds a phrase far into a long markdown on sqlite only: postgres keeps word positions up to 16 383', async () => {
        const { storage } = await tempStorage();
        const content = `${'x '.repeat(20_000)}needle haystack`;
        await storage.transaction((tx) => tx.insert(ticket('DEV-1', { content }), []));
        const ids = async (query: string) => (await storage.transaction((tx) => tx.search(parseSearch(query), { limit: 10 }))).hits.map((hit) => hit.id);

        expect(await ids('needle')).toEqual(['DEV-1']);
        expect(await ids('haystack')).toEqual(['DEV-1']);
        expect(await ids('"needle haystack"')).toEqual(backend === 'sqlite' ? ['DEV-1'] : []);
    });

    it('matches a phrase across the end of the title and the start of the markdown on postgres only', async () => {
        const { storage } = await tempStorage();
        await storage.transaction((tx) => tx.insert(ticket('DEV-1', { title: 'alpha omega', content: 'beta gamma' }), []));
        const ids = async (query: string) => (await storage.transaction((tx) => tx.search(parseSearch(query), { limit: 10 }))).hits.map((hit) => hit.id);

        expect(await ids('"alpha omega"')).toEqual(['DEV-1']);
        expect(await ids('"omega beta"')).toEqual(backend === 'postgres' ? ['DEV-1'] : []);
    });
});
