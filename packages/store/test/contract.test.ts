import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { ConflictError, InvalidError, NotFoundError, parseSearch, type LogRecord, type Storage, type Ticket, type TicketFilter, type TokenRecord } from '@kanban-agents/core';
import { SqliteStorage } from '#src/sqlite/storage';
import { backend, tempStorage } from './support/kanban.js';

/** The same suite on each store: the vitest project picks which. */
const backends: [string][] = [[backend]];

function tempDir(): string {
    const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-store-'));
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

const AT = '2026-06-15T12:00:00.000Z';

function ticket(id: string, changes: Partial<Ticket> = {}): Ticket {
    return {
        id,
        board: 'development',
        title: 'Fix login',
        status: 'ready',
        priority: 2,
        tags: {},
        assignees: [],
        takenAt: null,
        waitUntil: null,
        blockedBy: [],
        hold: null,
        pendingMove: null,
        visits: { ready: 1 },
        content: '',
        version: 1,
        createdBy: null,
        createdByToken: null,
        createdAt: AT,
        updatedAt: AT,
        archivedAt: null,
        ...changes,
    };
}

const moved = (id: string, at: string, from: string, to: string): LogRecord => ({
    entry: { at, type: 'move', from, to },
    activity: { at, ticket: id, type: 'move', from, to, pulled: false },
});

describe.each(backends)('%s storage', () => {
    const storage = async () => (await tempStorage()).storage;

    it('stores a ticket with its tags, blockers and other fields as they were', async () => {
        const store = await storage();
        const full = ticket('DEV-1', {
            tags: { size: 'light', area: 'ui' },
            assignees: ['builder'],
            blockedBy: [{ ticket: 'DEV-2', at: AT }, { reason: 'waiting on the owner', at: AT }],
            hold: { by: 'run-1', at: AT, token: 'token-2' },
            pendingMove: { to: 'done', at: AT, take: true },
            visits: { backlog: 1, ready: 2 },
            content: '# Login\n',
            createdBy: 'human',
            createdByToken: 'token-1',
        });

        await store.transaction((tx) => tx.insert(full, []));

        expect(await store.transaction((tx) => tx.ticket('DEV-1'))).toEqual(full);
        expect(await store.transaction((tx) => tx.ticket('DEV-9'))).toBeUndefined();
    });

    it('counts ticket numbers per prefix', async () => {
        const store = await storage();
        const numbers = await store.transaction(async (tx) => [
            await tx.nextNumber('DEV'), await tx.nextNumber('DEV'), await tx.nextNumber('OPS'),
        ]);

        expect(numbers).toEqual([1, 2, 1]);
    });

    it('writes nothing from a transaction that fails', async () => {
        const store = await storage();
        const failed = store.transaction(async (tx) => {
            await tx.nextNumber('DEV');
            await tx.insert(ticket('DEV-1'), [{ entry: { at: AT, type: 'create', status: 'ready' } }]);
            throw new Error('failed');
        });

        await expect(failed).rejects.toThrow('failed');
        expect(await store.transaction((tx) => tx.tickets({}))).toEqual([]);
        expect(await store.transaction((tx) => tx.nextNumber('DEV'))).toBe(1);
    });

    it('updates only the version it read, and replaces tags and blockers', async () => {
        const store = await storage();
        await store.transaction((tx) => tx.insert(ticket('DEV-1', { tags: { a: 'x' }, blockedBy: [{ reason: 'r', at: AT }] }), []));

        const saved = await store.transaction((tx) => tx.update(ticket('DEV-1', { tags: { b: 'y' }, title: 'New' }), 1, []));
        expect(saved).toMatchObject({ version: 2, tags: { b: 'y' }, blockedBy: [], title: 'New' });
        expect(await store.transaction((tx) => tx.ticket('DEV-1'))).toEqual(saved);

        await expect(store.transaction((tx) => tx.update(ticket('DEV-1'), 1, []))).rejects.toThrow(ConflictError);
        await expect(store.transaction((tx) => tx.update(ticket('DEV-9'), 1, []))).rejects.toThrow(NotFoundError);
    });

    it('filters tickets by board, ID and archived', async () => {
        const store = await storage();
        await store.transaction(async (tx) => {
            await tx.insert(ticket('DEV-1'), []);
            await tx.insert(ticket('DEV-2', { archivedAt: AT }), []);
            await tx.insert(ticket('OPS-1', { board: 'ops' }), []);
        });
        const ids = async (filter: TicketFilter) =>
            (await store.transaction((tx) => tx.tickets(filter))).map((found) => found.id).sort();

        expect(await ids({})).toEqual(['DEV-1', 'DEV-2', 'OPS-1']);
        expect(await ids({ boards: ['development'] })).toEqual(['DEV-1', 'DEV-2']);
        expect(await ids({ archived: false })).toEqual(['DEV-1', 'OPS-1']);
        expect(await ids({ archived: true })).toEqual(['DEV-2']);
        expect(await ids({ ids: ['OPS-1', 'DEV-9'] })).toEqual(['OPS-1']);
    });

    it('keeps the log per ticket, and the activity per board, oldest first', async () => {
        const store = await storage();
        await store.transaction(async (tx) => {
            await tx.insert(ticket('DEV-1'), [{ entry: { at: AT, type: 'create', status: 'ready' } }]);
            await tx.insert(ticket('OPS-1', { board: 'ops' }), []);
            await tx.update(ticket('DEV-1', { status: 'in-progress' }), 1, [moved('DEV-1', '2026-06-15T13:00:00.000Z', 'ready', 'in-progress')]);
            await tx.update(ticket('DEV-1', { status: 'done' }), 2, [
                { entry: { at: '2026-06-15T14:00:00.000Z', type: 'comment', comment: 'shipped' } },
                moved('DEV-1', '2026-06-15T14:00:00.000Z', 'in-progress', 'done'),
            ]);
            await tx.update(ticket('OPS-1', { board: 'ops', status: 'done' }), 1, [moved('OPS-1', '2026-06-15T15:00:00.000Z', 'ready', 'done')]);
        });

        const log = await store.transaction((tx) => tx.log('DEV-1'));
        expect(log.map((entry) => entry.type)).toEqual(['create', 'move', 'comment', 'move']);

        const activity = (options: { since?: Date; last?: number }) => store.transaction((tx) => tx.activity('development', options));
        expect((await activity({})).map((line) => line.to)).toEqual(['in-progress', 'done']);
        expect((await activity({ last: 1 })).map((line) => line.to)).toEqual(['done']);
        expect((await activity({ since: new Date('2026-06-15T13:30:00.000Z') })).map((line) => line.to)).toEqual(['done']);
    });

    it('stores attachments, and replaces them by name', async () => {
        const store = await storage();
        await store.transaction((tx) => tx.insert(ticket('DEV-1'), []));

        const text = new TextEncoder().encode('# Spec\n');
        const binary = new Uint8Array([0, 159, 146, 150]);
        await store.transaction(async (tx) => {
            await tx.putAttachment('DEV-1', 'spec.md', new TextEncoder().encode('old'), AT);
            await tx.putAttachment('DEV-1', 'spec.md', text, AT);
            await tx.putAttachment('DEV-1', 'shots/1.png', binary, AT);
        });

        const list = await store.transaction((tx) => tx.attachments('DEV-1'));
        expect(list).toEqual([
            { name: 'shots/1.png', bytes: 4, sha256: expect.stringMatching(/^[0-9a-f]{64}$/), isText: false, updatedAt: AT },
            { name: 'spec.md', bytes: 7, sha256: expect.any(String), isText: true, updatedAt: AT },
        ]);

        const found = await store.transaction((tx) => tx.attachment('DEV-1', 'shots/1.png'));
        expect(found?.bytes).toEqual(binary);
        expect(await store.transaction((tx) => tx.attachment('DEV-1', 'nope'))).toBeUndefined();

        expect(await store.transaction((tx) => tx.deleteAttachment('DEV-1', 'spec.md'))).toBe(true);
        expect(await store.transaction((tx) => tx.deleteAttachment('DEV-1', 'spec.md'))).toBe(false);
    });

    it('keeps tokens by the hash of their secret, and revokes them one by one or per ticket', async () => {
        const store = await storage();
        const token = (id: string, changes: Partial<TokenRecord> = {}): TokenRecord => ({
            id, name: id, role: 'agent', scope: { ticket: 'DEV-1', agent: 'builder', run: 'r1', holdAt: AT }, boards: null, createdBy: 'dispatch-dev', createdAt: AT, expiresAt: null, revokedAt: null, lastSeenAt: null, ...changes,
        });
        await store.transaction(async (tx) => {
            await tx.tokens.insert(token('human', { role: 'human', scope: null, createdBy: null }), 'hash-h');
            await tx.tokens.insert(token('d1', { role: 'dispatcher', scope: null, boards: ['WEB', 'API'], createdBy: 'human' }), 'hash-d');
            await tx.tokens.insert(token('a1'), 'hash-1');
            await tx.tokens.insert(token('a2', { scope: { ticket: 'DEV-2', agent: 'builder', run: 'r2', holdAt: AT } }), 'hash-2');
        });

        expect(await store.transaction((tx) => tx.tokens.bySecret('hash-h'))).toEqual(token('human', { role: 'human', scope: null, createdBy: null }));
        expect(await store.transaction((tx) => tx.tokens.bySecret('nope'))).toBeUndefined();
        // a dispatcher's boards, in their order
        expect(await store.transaction((tx) => tx.tokens.bySecret('hash-d'))).toEqual(token('d1', { role: 'dispatcher', scope: null, boards: ['WEB', 'API'], createdBy: 'human' }));
        expect((await store.transaction((tx) => tx.tokens.byId('d1')))?.boards).toEqual(['WEB', 'API']);
        expect((await store.transaction((tx) => tx.tokens.list())).find((found) => found.id === 'd1')?.boards).toEqual(['WEB', 'API']);
        await store.transaction((tx) => tx.tokens.revoke('d1', AT));
        expect((await store.transaction((tx) => tx.tokens.byId('a1')))?.name).toBe('a1');
        await store.transaction((tx) => tx.tokens.seen('human', '2026-06-15T12:05:00.000Z'));
        expect((await store.transaction((tx) => tx.tokens.byId('human')))?.lastSeenAt).toBe('2026-06-15T12:05:00.000Z');
        expect(await store.transaction((tx) => tx.tokens.byId('nope'))).toBeUndefined();
        expect(await store.transaction((tx) => tx.tokens.revokeForTicket('DEV-1', AT))).toBe(1);
        expect(await store.transaction((tx) => tx.tokens.revoke('a2', AT))).toBe(true);
        expect(await store.transaction((tx) => tx.tokens.revoke('a2', AT))).toBe(false);
        expect((await store.transaction((tx) => tx.tokens.list())).map((found) => [found.id, found.revokedAt])).toEqual([
            ['a1', AT], ['a2', AT], ['d1', AT], ['human', null],
        ]);
        // only revoked or expired agent tokens, and only those older than the cutoff
        expect(await store.transaction((tx) => tx.tokens.prune('2026-06-15T11:00:00.000Z'))).toBe(0);
        expect(await store.transaction((tx) => tx.tokens.prune('2026-06-16T00:00:00.000Z'))).toBe(2);
        expect((await store.transaction((tx) => tx.tokens.list())).map((found) => found.id)).toEqual(['d1', 'human']);
    });

    it('keeps every applied config, and knows the current one', async () => {
        const store = await storage();

        expect(await store.transaction((tx) => tx.configs.current())).toBeUndefined();
        await store.transaction((tx) => tx.configs.add({ boards: {} }, 'human', AT));
        const second = await store.transaction((tx) => tx.configs.add({ boards: { a: 1 } }, 'human', AT));

        expect(second).toEqual({ version: 2, config: { boards: { a: 1 } }, appliedBy: 'human', appliedAt: AT });
        expect(await store.transaction((tx) => tx.configs.current())).toEqual(second);
    });

    // other processes wait on the store's write lock. That is what the race tests cover
    it('runs the writing transactions of one process one at a time', async () => {
        const store = await storage();
        await store.transaction((tx) => tx.insert(ticket('DEV-1'), []));

        // each reads the version and writes the next one: interleaved, two would read the same version and one would fail
        const bump = () => store.transaction(async (tx) => {
            const current = (await tx.ticket('DEV-1'))!;
            await new Promise((resolve) => setTimeout(resolve, 1));
            await tx.update({ ...current, version: current.version + 1 }, current.version, []);
        });
        await Promise.all(Array.from({ length: 20 }, bump));

        expect((await store.transaction((tx) => tx.ticket('DEV-1')))!.version).toBe(21);
    });

    it('refuses a transaction started inside another, which would wait on itself', async () => {
        const store = await storage();

        await expect(store.transaction(() => store.transaction(async () => 1))).rejects.toThrow(/cannot start another/);
        // the outer one was rolled back, and the next one works
        expect(await store.transaction(async (tx) => tx.nextNumber('DEV'))).toBe(1);
    });

    it('refuses a NUL character anywhere, and writes nothing', async () => {
        const store = await storage();
        await store.transaction((tx) => tx.insert(ticket('DEV-1'), []));
        const refused = (work: Parameters<Storage['transaction']>[0]) => expect(store.transaction(work)).rejects.toBeInstanceOf(InvalidError);

        await refused((tx) => tx.insert(ticket('DEV-2', { title: 'a\0b' }), []));
        await refused((tx) => tx.insert(ticket('DEV-2', { content: 'a\0b' }), []));
        await refused((tx) => tx.insert(ticket('DEV-2', { tags: { area: 'a\0b' } }), []));
        await refused((tx) => tx.insert(ticket('DEV-2'), [moved('DEV-2', AT, 'ready', 'do\0ne')]));
        await refused((tx) => tx.update(ticket('DEV-1', { content: '\0' }), 1, []));
        await refused((tx) => tx.putAttachment('DEV-1', 'a\0.md', new Uint8Array([1]), AT));
        await refused((tx) => tx.configs.add({ boards: { 'a\0': 1 } }, 'human', AT));
        await refused((tx) => tx.outbox.add({ key: 'k', level: 'info', message: 'a\0b' }, AT));

        await store.transaction(async (tx) => {
            expect(await tx.ticket('DEV-2')).toBeUndefined();
            expect((await tx.ticket('DEV-1'))).toMatchObject({ version: 1, content: '' });
            expect(await tx.attachments('DEV-1')).toEqual([]);
            expect(await tx.configs.current()).toBeUndefined();
            expect(await tx.outbox.list(10)).toEqual([]);
        });
    });

    it('gives a lease to one holder at a time, until it runs out or is given up', async () => {
        const store = await storage();
        const at = (minutes: number) => new Date(Date.parse(AT) + minutes * 60_000).toISOString();
        const take = (holder: string, now: number, until: number) => store.transaction((tx) => tx.leases.take('workers', holder, at(now), at(until)));

        expect(await take('a', 0, 5)).toBe(true);
        // its holder renews it, another can't have it while it lasts
        expect(await take('a', 1, 6)).toBe(true);
        expect(await take('b', 5, 10)).toBe(false);
        // run out: until <= now
        expect(await take('b', 6, 11)).toBe(true);
        expect(await take('a', 7, 12)).toBe(false);

        // only its holder gives it up
        await store.transaction((tx) => tx.leases.release('workers', 'a'));
        expect(await take('a', 8, 13)).toBe(false);
        await store.transaction((tx) => tx.leases.release('workers', 'b'));
        expect(await take('a', 8, 13)).toBe(true);
        // other names are separate
        expect(await store.transaction((tx) => tx.leases.take('other', 'b', at(8), at(13)))).toBe(true);
    });

    it('orders by bytes, as sqlite does, whatever the locale', async () => {
        const store = await storage();
        await store.transaction(async (tx) => {
            await tx.insert(ticket('DEV-1'), []);
            for (const name of ['a.md', 'B.md', '_.md', 'Z/x.md']) {
                await tx.putAttachment('DEV-1', name, new Uint8Array([1]), AT);
            }
            for (const id of ['b', 'B', '_', 'a']) {
                await tx.tokens.insert({ id, name: id, role: 'human', scope: null, boards: null, createdBy: null, createdAt: AT, expiresAt: null, revokedAt: null, lastSeenAt: null }, `hash-${id}`);
            }
        });

        expect((await store.transaction((tx) => tx.attachments('DEV-1'))).map((info) => info.name)).toEqual(['B.md', 'Z/x.md', '_.md', 'a.md']);
        expect((await store.transaction((tx) => tx.tokens.list())).map((found) => found.id)).toEqual(['B', '_', 'a', 'b']);
    });

    it('breaks ties in search by ticket ID, as bytes', async () => {
        const store = await storage();
        await store.transaction(async (tx) => {
            for (const id of ['DEV-2', 'DEV-10', 'DEV-1']) {
                await tx.insert(ticket(id, { title: 'Same words' }), []);
            }
        });

        const hits = (await store.transaction((tx) => tx.search(parseSearch('same'), { limit: 10 }))).hits;
        expect(hits.map((hit) => hit.id)).toEqual(['DEV-1', 'DEV-10', 'DEV-2']);
    });

    describe('outbox', () => {
        const LATER = (minutes: number) => new Date(Date.parse(AT) + minutes * 60_000).toISOString();
        const note = (key: string, level: 'info' | 'action' = 'action') => ({ key, level, message: `about ${key}`, ticket: 'DEV-1' });

        it('adds a key once an hour, or once ever', async () => {
            const store = await storage();

            expect(await store.transaction((tx) => tx.outbox.add(note('a'), AT))).toBe(true);
            expect(await store.transaction((tx) => tx.outbox.add(note('a'), LATER(59)))).toBe(false);
            expect(await store.transaction((tx) => tx.outbox.add(note('a'), LATER(61)))).toBe(true);

            expect(await store.transaction((tx) => tx.outbox.add(note('b'), AT, { once: true }))).toBe(true);
            expect(await store.transaction((tx) => tx.outbox.add(note('b'), LATER(60 * 24 * 30), { once: true }))).toBe(false);

            expect((await store.transaction((tx) => tx.outbox.list(10))).map((entry) => entry.key)).toEqual(['b', 'a', 'a']);
        });

        it('hands out what is due, oldest first, leased, and records each attempt', async () => {
            const store = await storage();
            await store.transaction(async (tx) => {
                await tx.outbox.add(note('first'), AT);
                await tx.outbox.add(note('second', 'info'), AT);
                await tx.outbox.add(note('later'), LATER(10));
            });

            const due = await store.transaction((tx) => tx.outbox.claim(LATER(5), 10, LATER(10)));
            expect(due.map((entry) => entry.key)).toEqual(['first', 'second']);
            expect(due[0]).toMatchObject({
                level: 'action', message: 'about first', ticket: 'DEV-1', createdAt: AT, delivered: [], failed: [], once: false,
                attempts: 0, nextAttemptAt: AT, lastError: null, doneAt: null,
            });

            // claimed: nobody else gets them before the lease ends, at LATER(10)
            expect(await store.transaction((tx) => tx.outbox.claim(LATER(6), 10, LATER(11)))).toEqual([]);

            await store.transaction((tx) => tx.outbox.attempted(due[0]!.id, { delivered: ['hook'], failed: ['tg'], error: 'tg: refused', nextAttemptAt: LATER(20), done: false }, LATER(5)));
            await store.transaction((tx) => tx.outbox.attempted(due[1]!.id, { delivered: ['hook'], failed: [], error: null, nextAttemptAt: LATER(5), done: true }, LATER(5)));

            expect((await store.transaction((tx) => tx.outbox.claim(LATER(15), 10, LATER(30)))).map((entry) => entry.key)).toEqual(['later']);
            const retried = (await store.transaction((tx) => tx.outbox.claim(LATER(20), 10, LATER(40)))).find((entry) => entry.key === 'first');
            expect(retried).toMatchObject({ delivered: ['hook'], failed: ['tg'], attempts: 1, lastError: 'tg: refused', doneAt: null });
            expect((await store.transaction((tx) => tx.outbox.list(10))).find((entry) => entry.key === 'second')).toMatchObject({ attempts: 1, doneAt: LATER(5) });
        });

        it('claims an entry again once its lease is over, if nothing was recorded', async () => {
            const store = await storage();
            await store.transaction((tx) => tx.outbox.add(note('lost'), AT));

            expect(await store.transaction((tx) => tx.outbox.claim(AT, 10, LATER(5)))).toHaveLength(1);
            expect(await store.transaction((tx) => tx.outbox.claim(LATER(4), 10, LATER(9)))).toHaveLength(0);
            expect((await store.transaction((tx) => tx.outbox.claim(LATER(5), 10, LATER(10)))).map((entry) => entry.key)).toEqual(['lost']);
        });

        it('limits a claim, and counts keys by prefix since a time', async () => {
            const store = await storage();
            await store.transaction(async (tx) => {
                await tx.outbox.add(note('event:a:1'), AT);
                await tx.outbox.add(note('event:a:2'), LATER(30));
                await tx.outbox.add(note('event:b:1'), LATER(30));
                await tx.outbox.add(note('event:a_x:1'), LATER(30));
            });

            expect(await store.transaction((tx) => tx.outbox.claim(LATER(30), 1, LATER(40)))).toHaveLength(1);
            expect(await store.transaction((tx) => tx.outbox.count('event:a:', AT))).toBe(2);
            expect(await store.transaction((tx) => tx.outbox.count('event:a:', LATER(1)))).toBe(1);
            // _ and % are literal, not patterns
            expect(await store.transaction((tx) => tx.outbox.count('event:a_', AT))).toBe(1);
        });

        it('prunes only entries that are done, once entries much later', async () => {
            const store = await storage();
            await store.transaction(async (tx) => {
                await tx.outbox.add(note('done'), AT);
                await tx.outbox.add(note('open'), AT);
                await tx.outbox.add(note('once'), AT, { once: true });
            });
            const claimed = await store.transaction((tx) => tx.outbox.claim(AT, 10, AT));

            for (const entry of claimed.filter((found) => found.key !== 'open')) {
                await store.transaction((tx) => tx.outbox.attempted(entry.id, { delivered: [], failed: [], error: null, nextAttemptAt: AT, done: true }, AT));
            }

            expect((await store.transaction((tx) => tx.outbox.list(10))).find((entry) => entry.key === 'once')?.once).toBe(true);
            expect(await store.transaction((tx) => tx.outbox.prune(AT, AT))).toBe(0);
            // the once entry stays while only the short cutoff has passed it
            expect(await store.transaction((tx) => tx.outbox.prune(LATER(1), AT))).toBe(1);
            expect((await store.transaction((tx) => tx.outbox.list(10))).map((entry) => entry.key).sort()).toEqual(['once', 'open']);
            expect(await store.transaction((tx) => tx.outbox.prune(LATER(1), LATER(1)))).toBe(1);
            expect((await store.transaction((tx) => tx.outbox.list(10))).map((entry) => entry.key)).toEqual(['open']);
        });
    });

    describe('search', () => {
        async function searchable() {
            const store = await storage();
            await store.transaction(async (tx) => {
                await tx.insert(ticket('DEV-1', { title: 'Login fails', content: 'The page times out.' }), []);
                await tx.insert(ticket('DEV-2', { title: 'Billing', content: 'Users cannot login after the billing change.' }), []);
                await tx.insert(ticket('DEV-3', { title: 'Old login', content: 'single sign on', archivedAt: AT }), []);
                await tx.insert(ticket('OPS-1', { board: 'ops', title: 'Rotate keys', tags: { area: 'payments' } }), []);
                await tx.insert(ticket('OPS-2', { board: 'ops', title: 'Logs' }), []);
                await tx.putAttachment('OPS-2', 'notes.md', new TextEncoder().encode('the vendor uses saml for login'), AT);
                await tx.putAttachment('OPS-2', 'blob.bin', new Uint8Array([0, 1, 2]), AT);
            });

            return (query: string, options: { boards?: string[]; archived?: boolean; limit?: number } = {}) =>
                store.transaction((tx) => tx.search(parseSearch(query), { limit: 10, ...options }));
        }

        it('finds words in the title, content, tag values and text attachments, best match first', async () => {
            const search = await searchable();
            const result = await search('login');

            expect(result.total).toBe(4);
            // a match in the title weighs more than one in the content or an attachment
            expect(result.hits.slice(0, 2).map((hit) => hit.id).sort()).toEqual(['DEV-1', 'DEV-3']);
            expect(result.hits.slice(2).map((hit) => hit.id)).toEqual(['DEV-2', 'OPS-2']);
            expect((await search('payments')).hits.map((hit) => hit.id)).toEqual(['OPS-1']);
        });

        it('shows where it matched', async () => {
            const search = await searchable();

            expect((await search('vendor')).hits[0]).toEqual({
                id: 'OPS-2', board: 'ops', title: 'Logs', status: 'ready', archived: false, snippet: expect.stringContaining('[vendor]'),
            });
        });

        it('needs every word, keeps phrases together and leaves out excluded words', async () => {
            const search = await searchable();
            const ids = async (query: string) => (await search(query)).hits.map((hit) => hit.id).sort();

            expect(await ids('login billing')).toEqual(['DEV-2']);
            expect(await ids('"sign on"')).toEqual(['DEV-3']);
            expect(await ids('"on sign"')).toEqual([]);
            expect(await ids('login -billing -saml')).toEqual(['DEV-1', 'DEV-3']);
            expect(await ids('LOGIN')).toEqual(['DEV-1', 'DEV-2', 'DEV-3', 'OPS-2']);
        });

        it('finds the same words on every store: accents, case, joined words, phrases and exclusions', async () => {
            const store = await storage();
            await store.transaction(async (tx) => {
                await tx.insert(ticket('DEV-1', { title: 'Café menu' }), []);
                await tx.insert(ticket('DEV-2', { title: 'Cafe hours' }), []);
                await tx.insert(ticket('DEV-3', { content: 'Fix the foo-bar widget' }), []);
                await tx.insert(ticket('DEV-4', { content: 'the bar is open, foo is closed' }), []);
                await tx.insert(ticket('DEV-5', { content: 'Naïve RÉSUMÉ parser', tags: { area: 'Zoë' } }), []);
            });
            const ids = async (query: string) =>
                (await store.transaction((tx) => tx.search(parseSearch(query), { limit: 10 }))).hits.map((hit) => hit.id).sort();

            expect(await ids('cafe')).toEqual(['DEV-1', 'DEV-2']);
            expect(await ids('café')).toEqual(['DEV-1', 'DEV-2']);
            expect(await ids('CAFÉ -hours')).toEqual(['DEV-1']);
            expect(await ids('foo')).toEqual(['DEV-3', 'DEV-4']);
            expect(await ids('bar')).toEqual(['DEV-3', 'DEV-4']);
            expect(await ids('foo-bar')).toEqual(['DEV-3']);
            expect(await ids('"foo bar"')).toEqual(['DEV-3']);
            expect(await ids('"bar foo"')).toEqual([]);
            expect(await ids('naive resume')).toEqual(['DEV-5']);
            expect(await ids('zoe')).toEqual(['DEV-5']);
            // whole words only, no stemming
            expect(await ids('caf')).toEqual([]);
            expect(await ids('parsers')).toEqual([]);
        });

        it('ignores case in other scripts too', async () => {
            const store = await storage();
            await store.transaction((tx) => tx.insert(ticket('DEV-1', { title: 'Привет мир' }), []));
            const ids = async (query: string) =>
                (await store.transaction((tx) => tx.search(parseSearch(query), { limit: 10 }))).hits.map((hit) => hit.id);

            expect(await ids('привет')).toEqual(['DEV-1']);
            expect(await ids('ПРИВЕТ МИР')).toEqual(['DEV-1']);
        });

        it('stores a markdown of several MB, and finds its first words', async () => {
            const store = await storage();
            const content = `opening ${'filler words '.repeat(400_000)}`;
            await store.transaction((tx) => tx.insert(ticket('DEV-1', { content }), []));

            expect(content.length).toBeGreaterThan(4_000_000);
            expect((await store.transaction((tx) => tx.ticket('DEV-1')))?.content).toBe(content);
            expect((await store.transaction((tx) => tx.search(parseSearch('opening'), { limit: 10 }))).hits.map((hit) => hit.id)).toEqual(['DEV-1']);
        });

        it('can be limited to boards, to unarchived tickets, and to a number of hits', async () => {
            const search = await searchable();

            expect((await search('login', { boards: ['ops'] })).hits.map((hit) => hit.id)).toEqual(['OPS-2']);
            expect((await search('login', { boards: [] })).total).toBe(0);
            expect((await search('login', { archived: false })).hits.map((hit) => hit.id)).not.toContain('DEV-3');
            expect(await search('login', { limit: 1 })).toMatchObject({ total: 4, hits: [expect.anything()] });
        });

        it('follows changes to the ticket and its attachments', async () => {
            const store = await storage();
            await store.transaction((tx) => tx.insert(ticket('DEV-1', { title: 'First' }), []));
            const ids = async (query: string) =>
                (await store.transaction((tx) => tx.search(parseSearch(query), { limit: 10 }))).hits.map((hit) => hit.id);

            await store.transaction((tx) => tx.update(ticket('DEV-1', { title: 'Second' }), 1, []));
            expect(await ids('first')).toEqual([]);
            expect(await ids('second')).toEqual(['DEV-1']);

            await store.transaction((tx) => tx.putAttachment('DEV-1', 'a.md', new TextEncoder().encode('third'), AT));
            expect(await ids('third')).toEqual(['DEV-1']);
            await store.transaction((tx) => tx.deleteAttachment('DEV-1', 'a.md'));
            expect(await ids('third')).toEqual([]);
        });
    });
});

describe.runIf(backend === 'sqlite')('sqlite', () => {
    it('reads in a read-only transaction while another process writes', async () => {
        const file = join(tempDir(), 'kanban.db');
        const storage = new SqliteStorage(file);
        onTestFinished(() => storage.close());
        await storage.transaction((tx) => tx.insert(ticket('DEV-1'), []));

        const other = new Database(file);
        other.exec('BEGIN IMMEDIATE');

        try {
            expect((await storage.transaction((tx) => tx.ticket('DEV-1'), { readonly: true }))?.id).toBe('DEV-1');
        } finally {
            other.exec('ROLLBACK');
            other.close();
        }
    });

    it('keeps one search row per ticket, without a copy of its text', async () => {
        const file = join(tempDir(), 'kanban.db');
        const storage = new SqliteStorage(file);
        onTestFinished(() => storage.close());

        await storage.transaction(async (tx) => {
            await tx.insert(ticket('DEV-1', { content: 'first' }), []);
            await tx.insert(ticket('DEV-2'), []);
            for (let version = 1; version <= 5; version++) {
                await tx.update(ticket('DEV-1', { content: `version ${version}` }), version, []);
            }
            await tx.putAttachment('DEV-1', 'a.md', new TextEncoder().encode('attached'), AT);
        });

        const raw = new Database(file, { readonly: true });

        try {
            expect(raw.prepare('SELECT count(*) AS rows FROM ticket_search').get()).toEqual({ rows: 2 });
            expect(raw.prepare('SELECT count(*) AS rows FROM search_rows').get()).toEqual({ rows: 2 });
            // contentless: no table holds the indexed text
            expect(raw.prepare("SELECT name FROM sqlite_master WHERE name = 'ticket_search_content'").get()).toBeUndefined();
        } finally {
            raw.close();
        }

        const ids = async (query: string) =>
            (await storage.transaction((tx) => tx.search(parseSearch(query), { limit: 10 }))).hits.map((hit) => [hit.id, hit.snippet]);
        expect(await ids('version')).toEqual([['DEV-1', '[version] 5']]);
        expect(await ids('first')).toEqual([]);
        expect(await ids('attached')).toEqual([['DEV-1', '[attached]']]);
    });
});

