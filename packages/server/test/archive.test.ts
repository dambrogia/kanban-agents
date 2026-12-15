import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MANIFEST, sha256, type ArchiveEntry } from '@kanban-agents/api';
import {
    BINARY, differences, entriesOf, harness, json, populate, roundTrip, tarOf, tempDir, text, twoBoards,
} from './support/archive.js';

const sqlite = () => join(tempDir(), 'kanban.db');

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
        expect(manifest).toMatchObject({ format: 'kanban-agents-export', version: 1, exportedBy: 'human', counts: { configs: 2, tokens: 3, tickets: 4, attachments: 3 } });
        expect(manifest.files.map((file: { path: string }) => file.path)).toEqual(entries.slice(0, -1).map((entry) => entry.path));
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

    const replace = (entries: ArchiveEntry[], path: string, change: (bytes: Uint8Array) => Uint8Array) =>
        entries.map((entry) => (entry.path === path ? { path, bytes: change(entry.bytes) } : entry));
    const editJson = (change: (value: any) => void) => (bytes: Uint8Array) => {
        const value = JSON.parse(new TextDecoder().decode(bytes));
        change(value);
        return text(JSON.stringify(value));
    };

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
        const result = await Promise.race([write, new Promise((resolve) => setTimeout(() => resolve('blocked'), 5_000))]);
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
