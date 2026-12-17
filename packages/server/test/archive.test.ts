import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LOG_BYTES_PER_FILE, MANIFEST, sha256, type ArchiveEntry } from '@kanban-agents/api';
import {
    BINARY, differences, entriesOf, harness, json, populate, roundTrip, tarOf, tempDir, text, twoBoards,
} from './support/archive.js';

// these start servers and move megabytes, which takes more than 5 s on a busy machine
vi.setConfig({ testTimeout: 60_000 });

const sqlite = () => join(tempDir(), 'kanban.db');

/** The files with the manifest made to list them as they are now, so only the checks past the manifest's can refuse them. */
function relisted(entries: ArchiveEntry[], counts: Record<string, number> = {}): ArchiveEntry[] {
    const files = entries.filter((entry) => entry.path !== MANIFEST);
    const manifest = json(entries.find((entry) => entry.path === MANIFEST)!);
    manifest.files = files.map((entry) => ({ path: entry.path, bytes: entry.bytes.length, sha256: sha256(entry.bytes) }));
    manifest.counts = { ...manifest.counts, ...counts };
    return [...files, { path: MANIFEST, bytes: text(JSON.stringify(manifest)) }];
}

const editJson = (change: (value: any) => void) => (bytes: Uint8Array) => {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    change(value);
    return text(JSON.stringify(value));
};

const replace = (entries: ArchiveEntry[], path: string, change: (bytes: Uint8Array) => Uint8Array) =>
    entries.map((entry) => (entry.path === path ? { path, bytes: change(entry.bytes) } : entry));

describe('export and import', () => {
    it('restores everything into an empty server, without the run that held a ticket', async () => {
        const { target, tokens, exported } = await roundTrip(sqlite(), sqlite());
        const { call } = target;

        // the run is gone, so the ticket is free again; DEV-2, taken by a person without a hold, stays taken
        const restored = (await call(target.human, 'GET', '/tickets/DEV-1')).body;
        expect(restored).toMatchObject({ hold: null, pendingMove: null, takenAt: null, status: 'ready' });
        expect((await call(target.human, 'GET', '/tickets/DEV-2')).body.takenAt).not.toBeNull();

        // the counters go on where they were
        expect((await call(target.human, 'POST', '/tickets', { board: 'DEV', title: 'Next', priority: 2 })).body.id).toBe('DEV-4');
        expect((await call(target.human, 'POST', '/tickets', { board: 'OPS', title: 'Next', priority: 2 })).body.id).toBe('OPS-2');

        // the owner's and dispatchers' tokens work with their old secrets, with their boards; the agent's is gone
        const exportedHuman = JSON.parse(new TextDecoder().decode((await entriesOf(exported)).find((entry) => entry.path === 'tokens.json')!.bytes))
            .find((token: { name: string }) => token.name === 'dispatch-dev');
        expect(exportedHuman.secretHash).toMatch(/^[0-9a-f]{64}$/);
        expect((await call(tokens.scoped, 'GET', '/whoami')).body).toMatchObject({ name: 'dispatch-dev', role: 'dispatcher', boards: ['development'] });
        expect((await call(tokens.agent, 'GET', '/whoami')).status).toBe(401);
        expect((await call(tokens.scoped, 'POST', '/dispatch/pop', { boards: ['OPS'] })).status).toBe(403);
    });

    it('exports the restored server as it was exported, but for the tokens and the freed ticket', async () => {
        const { target, exported } = await roundTrip(sqlite(), sqlite());
        const again = await target.exportTar();

        expect(await differences(exported, again.bytes)).toEqual([MANIFEST, 'tickets/DEV-1/ticket.json', 'tokens.json']);

        const files = (await entriesOf(again.bytes)).map((entry) => entry.path);
        expect(files.slice(0, 3)).toEqual(['configs.json', 'counters.json', 'tokens.json']);
        expect(files.at(-1)).toBe(MANIFEST);
        expect(files).toContain('tickets/DEV-1/attachments/reviews/round-1.md');
        expect(files.filter((path) => path.startsWith('log/'))).toEqual(['log/000001.jsonl']);
    });

    it('keeps every config version, and the ordering of tickets by number', async () => {
        const source = await harness(sqlite(), twoBoards());
        await populate(source);
        const entries = await entriesOf((await source.exportTar()).bytes);
        const configs = json(entries.find((entry) => entry.path === 'configs.json')!);

        expect(configs.map((config: { version: number }) => config.version)).toEqual([1, 2]);
        expect(json(entries.find((entry) => entry.path === 'counters.json')!)).toEqual({ DEV: 3, OPS: 1 });
        expect(entries.filter((entry) => entry.path.endsWith('/ticket.json')).map((entry) => entry.path))
            .toEqual(['tickets/DEV-1/ticket.json', 'tickets/DEV-2/ticket.json', 'tickets/DEV-3/ticket.json', 'tickets/OPS-1/ticket.json']);
        expect(sha256(entries.find((entry) => entry.path === 'tickets/DEV-1/attachments/shots/one.png')!.bytes)).toBe(sha256(BINARY));

        const manifest = json(entries.at(-1)!);
        expect(manifest).toMatchObject({ format: 'kanban-agents-export', version: 1, exportedBy: 'human', counts: { configs: 2, tokens: 3, tickets: 4, attachments: 3, runs: 1 } });
        expect(manifest.files.map((file: { path: string }) => file.path)).toEqual(entries.slice(0, -1).map((entry) => entry.path));
    });

    it('keeps the runs with their models, and who wrote each log entry', async () => {
        const source = await harness(sqlite(), twoBoards());
        await populate(source);
        const [started, ...others] = await source.storage.transaction((tx) => tx.runs.list({}), { readonly: true });
        expect(others).toEqual([]);
        await source.storage.transaction((tx) => tx.runs.end(started!.id, {
            at: new Date().toISOString(), status: 'ready', outcome: 'blocked',
            usage: { agentMs: 1_000, tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, costUsd: 0.5, models: [{ model: 'claude-haiku', input: 1, output: 2, cacheRead: 3, cacheWrite: 4, costUsd: 0.5 }] },
        }));

        const exported = await source.exportTar();
        expect((await entriesOf(exported.bytes)).map((entry) => entry.path).filter((path) => path.startsWith('runs/'))).toEqual(['runs/000001.jsonl']);

        const target = await harness(sqlite());
        const imported = await target.importTar(exported.bytes);
        expect(imported.body).toMatchObject({ runs: 1 });

        const read = (h: typeof source) => h.storage.transaction((tx) => tx.runs.get(started!.id), { readonly: true });
        expect(await read(target)).toEqual(await read(source));
        expect(await read(target)).toMatchObject({ outcome: 'blocked', costUsd: 0.5, models: [{ model: 'claude-haiku', costUsd: 0.5 }] });

        const log = (await target.call(target.human, 'GET', '/tickets/DEV-1/log')).body;
        expect(log).toContainEqual(expect.objectContaining({ type: 'pending-move', role: 'agent', agent: 'builder', run: started!.id }));
        expect(log).toContainEqual(expect.objectContaining({ type: 'take', role: 'dispatcher' }));
    });

    it('exports and imports only for the owner', async () => {
        const source = await harness(sqlite(), twoBoards());
        const exported = await source.exportTar();
        const target = await harness(sqlite());

        expect((await source.exportTar(source.dispatcher)).status).toBe(403);
        expect(await target.importTar(exported.bytes, target.dispatcher)).toMatchObject({ status: 403, body: { code: 7 } });
        expect((await target.importTar(exported.bytes)).status).toBe(200);
    });
});

describe('an import that is refused', () => {
    /** An export of a populated server, as its files, and an empty server to import into. */
    async function setup() {
        const source = await harness(sqlite(), twoBoards());
        await populate(source);
        const entries = await entriesOf((await source.exportTar()).bytes);
        const target = await harness(sqlite());
        return { source, entries, target };
    }


    it('leaves the server empty, so a good import still goes in after each', async () => {
        const { entries, target } = await setup();
        const good = await tarOf(entries);
        const devFiles = entries.map((entry) => entry.path).filter((path) => path.startsWith('tickets/DEV-1/')).length
            + entries.findIndex((entry) => entry.path.startsWith('tickets/DEV-1/')) - 1;
        const cases: [string, Uint8Array, RegExp][] = [
            ['cut off', good.subarray(0, good.length - 3000), /cut off/],
            ['a file changed, not its manifest', await tarOf(replace(entries, 'tickets/DEV-2/ticket.md', () => text('changed\n'))), /doesn't match its manifest/],
            ['the manifest changed', await tarOf(replace(entries, MANIFEST, editJson((manifest) => { manifest.counts.tickets = 9; }))), /doesn't match its manifest/],
            ['a file after the manifest', await tarOf([...entries, { path: 'extra.json', bytes: text('{}') }]), /after its manifest/],
            ['files out of order', await tarOf([entries[1]!, entries[0]!, ...entries.slice(2)]), /where configs.json should be/],
            ['a ticket.json for another ticket', await tarOf(replace(entries, 'tickets/DEV-2/ticket.json', editJson((ticket) => { ticket.id = 'DEV-9'; }))), /not the ticket its folder names/],
            ['an attachment that isn\'t listed', await tarOf([...entries.slice(0, devFiles + 1), { path: 'tickets/DEV-1/attachments/extra.md', bytes: text('x') }, ...entries.slice(devFiles + 1)]), /isn't listed/],
            ['a ticket past its counter', await tarOf(replace(entries, 'counters.json', editJson((counters) => { counters.DEV = 2; }))), /past its prefix's counter/],
            ['no manifest', await tarOf(entries.slice(0, -1)), /no manifest/],
            ['a damaged ticket', await tarOf(replace(entries, 'tickets/OPS-1/ticket.json', editJson((ticket) => { ticket.priority = 0; }))), /OPS-1|priority/],
        ];

        for (const [name, bytes, message] of cases) {
            const reply = await target.importTar(bytes);
            expect(reply.status, name).toBe(400);
            expect(reply.body.message, name).toMatch(message);
            expect((await target.call(target.human, 'GET', '/admin/config')).body, name).toBeNull();
        }

        expect((await target.importTar(good)).status).toBe(200);
        expect((await target.call(target.human, 'GET', '/tickets/OPS-1')).body.title).toBe('Deploy');
    });

    it('refuses a server that isn\'t empty, with code 5', async () => {
        const { source, entries } = await setup();

        expect(await source.importTar(await tarOf(entries))).toMatchObject({ status: 409, body: { code: 5 } });

        // a config alone makes a server not empty
        const configured = await harness(sqlite(), twoBoards());
        expect((await configured.importTar(await tarOf(entries))).status).toBe(409);
    });
});

describe('an export while the server works', () => {
    it('reads one state on its own connection, without holding up writes', async () => {
        const source = await harness(sqlite(), twoBoards());
        await source.call(source.human, 'POST', '/tickets', { board: 'OPS', title: 'Big', priority: 2 });
        await source.call(source.human, 'POST', '/tickets', { board: 'OPS', title: 'Bigger', priority: 2 });

        // many files, large enough in all that the export waits for its reader
        for (let i = 0; i < 60; i++) {
            const reply = await source.call(source.human, 'PUT', `/tickets/OPS-${(i % 2) + 1}/attachments/big-${i}.bin`, undefined, { bytes: new Uint8Array(1024 * 1024).fill(i + 1) });
            expect(reply.status).toBe(200);
        }

        const response = await fetch(`${source.url}/admin/export`, { headers: { Authorization: `Bearer ${source.human}` } });
        const reader = response.body!.getReader();
        const chunks: Uint8Array[] = [(await reader.read()).value!];

        // while the export is paused, a write goes through
        const write = source.call(source.human, 'POST', '/tickets', { board: 'DEV', title: 'Written during the export', priority: 2 });
        const result = await Promise.race([write, new Promise((resolve) => setTimeout(() => resolve('blocked'), 15_000))]);
        expect(result).toMatchObject({ status: 201 });

        for (let next = await reader.read(); ! next.done; next = await reader.read()) {
            chunks.push(next.value);
        }

        // and the export is the state from before it
        const paths = (await entriesOf(Buffer.concat(chunks))).map((entry) => entry.path);
        expect(paths).toContain('tickets/OPS-2/attachments/big-59.bin');
        expect(paths).not.toContain('tickets/DEV-1/ticket.json');
    });
});

describe('an import that doesn\'t make sense', () => {
    async function setup() {
        const source = await harness(sqlite(), twoBoards());
        await populate(source);
        return { entries: await entriesOf((await source.exportTar()).bytes), target: await harness(sqlite()) };
    }

    it('refuses a ticket that doesn\'t fit the last config, and a log record of another ticket\'s board or activity', async () => {
        const { entries, target } = await setup();
        const log = (change: (records: any[]) => void) => (bytes: Uint8Array) => {
            const records = new TextDecoder().decode(bytes).trim().split('\n').map((line) => JSON.parse(line));
            change(records);
            return text(records.map((record) => `${JSON.stringify(record)}\n`).join(''));
        };
        // DEV-2 with an ID that has no number
        const renamed = entries.map((entry) => (entry.path.startsWith('tickets/DEV-2/')
            ? { path: entry.path.replace('tickets/DEV-2/', 'tickets/DEV2/'), bytes: entry.path.endsWith('ticket.json') ? editJson((ticket) => { ticket.id = 'DEV2'; })(entry.bytes) : entry.bytes }
            : entry));
        const cases: [string, ArchiveEntry[], RegExp][] = [
            ['a status the board doesn\'t have', replace(entries, 'tickets/DEV-2/ticket.json', editJson((ticket) => { ticket.status = 'nowhere'; })), /DEV-2 doesn't fit the last config/],
            ['another board than its prefix\'s', replace(entries, 'tickets/DEV-2/ticket.json', editJson((ticket) => { ticket.board = 'operations'; })), /DEV-2 doesn't fit the last config/],
            ['a board that isn\'t there', replace(entries, 'tickets/DEV-2/ticket.json', editJson((ticket) => { ticket.board = 'research'; })), /DEV-2 doesn't fit the last config/],
            ['an ID without a number', renamed, /DEV2 doesn't fit the last config/],
            ['a log record with another board', replace(entries, 'log/000001.jsonl', log((records) => { records[0].board = 'operations'; })), /another ticket's board or activity/],
            ['a log record with another ticket\'s activity', replace(entries, 'log/000001.jsonl', log((records) => {
                records.find((record) => record.activity !== null).activity.ticket = 'OPS-1';
            })), /another ticket's board or activity/],
        ];

        for (const [name, changed, message] of cases) {
            const reply = await target.importTar(await tarOf(relisted(changed)));
            expect(reply.status, name).toBe(400);
            expect(reply.body.message, name).toMatch(message);
            expect((await target.call(target.human, 'GET', '/admin/config')).body, name).toBeNull();
        }

        expect((await target.importTar(await tarOf(entries))).status).toBe(200);
    });

    it('refuses with code 5 a server that already has one of the tokens, by ID or by secret, writing nothing', async () => {
        const { entries, target } = await setup();
        // the target's own owner token, as an export of it lists it
        const own = json((await entriesOf((await target.exportTar()).bytes)).find((entry) => entry.path === 'tokens.json')!)
            .find((token: { name: string }) => token.name === 'human');
        const exported = json(entries.find((entry) => entry.path === 'tokens.json')!);
        const cases: [string, unknown][] = [
            ['the same token', own],
            ['another ID with the same secret', { ...own, id: 'another-id' }],
            ['the same ID with another secret', { ...own, secretHash: 'b'.repeat(64) }],
        ];

        for (const [name, token] of cases) {
            const changed = replace(entries, 'tokens.json', () => text(JSON.stringify([...exported, token])));
            const reply = await target.importTar(await tarOf(relisted(changed, { tokens: exported.length + 1 })));

            expect(reply.status, name).toBe(409);
            expect(reply.body, name).toMatchObject({ code: 5, message: expect.stringMatching(/already has the token human/) });
            expect((await target.call(target.human, 'GET', '/admin/config')).body, name).toBeNull();
            expect((await target.call(target.human, 'GET', '/admin/tokens')).body, name).toHaveLength(2);
        }

        expect((await target.importTar(await tarOf(entries))).status).toBe(200);
    });
});

describe('the log of an export', () => {
    it('is split into files of about 8 MB, which import back in order', async () => {
        const source = await harness(sqlite(), twoBoards());
        expect((await source.call(source.human, 'POST', '/tickets', { board: 'DEV', title: 'Chatty', priority: 2 })).status).toBe(201);
        // straight into the store: through the API, this many comments would take long
        const comment = 'x'.repeat(2_000);
        const records = Array.from({ length: 4_500 }, (_, index) => ({
            ticket: 'DEV-1',
            board: 'development',
            entry: { at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(), type: 'comment' as const, author: 'human', comment: `${index} ${comment}` },
            activity: null,
        }));
        await source.storage.transaction((tx) => tx.exports.putLog(records as never));

        const entries = await entriesOf((await source.exportTar()).bytes);
        const logs = entries.filter((entry) => entry.path.startsWith('log/'));

        expect(logs.map((entry) => entry.path)).toEqual(['log/000001.jsonl', 'log/000002.jsonl']);
        expect(logs[0]!.bytes.length).toBeLessThanOrEqual(LOG_BYTES_PER_FILE);
        expect(logs[0]!.bytes.length).toBeGreaterThan(LOG_BYTES_PER_FILE - 3_000);
        const lines = logs.flatMap((entry) => new TextDecoder().decode(entry.bytes).trim().split('\n'));
        expect(lines).toHaveLength(4_501);
        expect(lines.map((line) => JSON.parse(line).entry.type)).toEqual(['create', ...Array(4_500).fill('comment')]);

        const target = await harness(sqlite());
        expect((await target.importTar(await tarOf(entries))).body).toMatchObject({ log: 4_501 });
        const log = (await target.call(target.human, 'GET', '/tickets/DEV-1/log')).body;
        expect(log).toHaveLength(4_501);
        expect(log.at(-1).comment).toBe(`4499 ${comment}`);
    });
});

describe('an import whose upload stops', () => {
    it('is given up after 60 s without data, and rolled back', async () => {
        const source = await harness(sqlite(), twoBoards());
        await populate(source);
        const tar = (await source.exportTar()).bytes;
        const target = await harness(sqlite());
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        // part of the export, then nothing more, without closing
        const body = new ReadableStream<Uint8Array>({
            start(opened) {
                controller = opened;
                opened.enqueue(tar.subarray(0, 4096));
            },
        });

        // only the import's own clock: the server and fetch keep their real timers
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

        try {
            let settled = false;
            const reply = fetch(`${target.url}/admin/import`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${target.human}`, 'Content-Type': 'application/x-tar' },
                body,
                duplex: 'half',
            } as RequestInit).then(async (response) => ({ status: response.status, body: await response.json() as any }));
            reply.finally(() => {
                settled = true;
            });

            const turns = async (count: number) => {
                for (let turn = 0; turn < count && ! settled; turn++) {
                    await new Promise((resolve) => setImmediate(resolve));
                }
            };

            // the import waits for more: after 59 s it still does, and a minute after the last data it gives up
            await turns(1_000);
            vi.advanceTimersByTime(59_000);
            await turns(500);
            expect(settled).toBe(false);
            vi.advanceTimersByTime(1_500);
            await turns(2_000);
            expect(settled).toBe(true);

            vi.useRealTimers();
            const result = await reply;
            expect(result.status).toBe(400);
            expect(result.body.message).toMatch(/No data came for 60 s, so the import was given up/);
        } finally {
            vi.useRealTimers();
            try {
                controller.close();
            } catch {
                // already cancelled by the server
            }
        }

        // nothing was kept, and the store takes writes and a whole import again
        expect((await target.call(target.human, 'GET', '/admin/config')).body).toBeNull();
        expect((await target.importTar(tar)).status).toBe(200);
    });
});
