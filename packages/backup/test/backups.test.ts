import * as fs from 'node:fs';
import { Readable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it, onTestFinished } from 'vitest';
import { KanbanClient, MANIFEST, sha256, writeTar, type ArchiveManifest } from '@kanban-agents/client';
import { startTestServer } from '@kanban-agents/server/testing';
import { BackupError, Backups, type ObjectStore, type StoredObject } from '#src/index';

/** Objects in memory, recording what each put did. */
class MemoryStore implements ObjectStore {
    readonly objects = new Map<string, { body: Buffer; modifiedAt: string }>();
    readonly puts: { key: string; error?: Error }[] = [];

    async put(key: string, body: Readable): Promise<{ bytes: number }> {
        const chunks: Buffer[] = [];

        try {
            for await (const chunk of body) {
                chunks.push(chunk as Buffer);
            }
        } catch (error) {
            this.puts.push({ key, error: error as Error });
            throw error;
        }

        this.puts.push({ key });
        const joined = Buffer.concat(chunks);
        this.objects.set(key, { body: joined, modifiedAt: new Date().toISOString() });
        return { bytes: joined.length };
    }

    async list(prefix: string): Promise<StoredObject[]> {
        return [...this.objects].filter(([key]) => key.startsWith(prefix)).map(([key, found]) => ({ key, bytes: found.body.length, modifiedAt: found.modifiedAt }));
    }

    async get(key: string): Promise<Readable> {
        const found = this.objects.get(key);

        if (found === undefined) {
            throw new Error(`NoSuchKey: ${key}`);
        }

        return Readable.from([found.body]);
    }

    async delete(key: string): Promise<void> {
        this.objects.delete(key);
    }
}

const exampleConfig = () => JSON.parse(fs.readFileSync(new URL('../../core/example.config.json', import.meta.url), 'utf8'));

async function bytesOf(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
    const chunks: Buffer[] = [];

    for await (const chunk of stream) {
        chunks.push(Buffer.from(chunk));
    }

    return Buffer.concat(chunks);
}

/** A server with a few tickets, and the whole of its export. */
async function exported() {
    const server = await startTestServer(exampleConfig());
    onTestFinished(() => server.close());
    const client = new KanbanClient({ url: server.url, token: server.human });

    for (let i = 1; i <= 3; i++) {
        const ticket = await client.createTicket({ board: 'development', title: `Ticket ${i}`, priority: 2, content: `# ${i}\n` });
        await client.attach(ticket.id, 'notes.md', new TextEncoder().encode(`notes ${i}`));
    }

    return { client, tar: await bytesOf(await client.admin.export()) };
}

/** A tar with these files and a manifest that lists listed, or the real files. */
function handmade(files: { path: string; bytes: Uint8Array }[], listed = files, change: Partial<ArchiveManifest> = {}): Promise<Buffer> {
    const manifest: ArchiveManifest = {
        format: 'kanban-agents-export',
        version: 1,
        ...change,
        exportedAt: '2026-01-01T00:00:00.000Z',
        exportedBy: 'human',
        counts: { configs: 0, tokens: 0, tickets: 0, attachments: 0, runs: 0, log: 0 },
        files: listed.map((file) => ({ path: file.path, bytes: file.bytes.length, sha256: sha256(file.bytes) })),
        ...change,
    };

    return bytesOf(writeTar([...files, { path: MANIFEST, bytes: new TextEncoder().encode(JSON.stringify(manifest)) }]));
}

const at = new Date('2026-12-15T20:21:07.123Z');

describe('Backups', () => {
    it('uploads an export, gzipped, as <prefix>/kanban-<time>.tar.gz, with its manifest', async () => {
        const { tar } = await exported();
        const store = new MemoryStore();
        const backups = new Backups({ bucket: 'b', prefix: 'hourly' }, store);

        const uploaded = await backups.upload(Readable.from([tar]), at);

        expect(uploaded.key).toBe('hourly/kanban-2026-12-15T20-21-07.123Z.tar.gz');
        expect(uploaded.modifiedAt).toBe(at.toISOString());
        expect(uploaded.manifest.counts).toMatchObject({ tickets: 3, attachments: 3 });
        const stored = store.objects.get(uploaded.key)!;
        expect(uploaded.bytes).toBe(stored.body.length);
        expect(gunzipSync(stored.body).equals(tar)).toBe(true);
    });

    it('takes the export in any chunks, as it arrives from the server', async () => {
        const { client } = await exported();
        const store = new MemoryStore();

        const uploaded = await new Backups({ bucket: 'b', prefix: 'kanban' }, store).upload(await client.admin.export(), at);

        expect(uploaded.manifest.counts.tickets).toBe(3);
        expect(store.objects.size).toBe(1);
    });

    it('stores nothing when the export is cut off', async () => {
        const { tar } = await exported();
        const store = new MemoryStore();
        const backups = new Backups({ bucket: 'b', prefix: 'hourly' }, store);
        // in small chunks, so the upload has started when the end is missing
        const cut = tar.subarray(0, tar.length - 1536);
        const chunks = Array.from({ length: Math.ceil(cut.length / 4096) }, (_, index) => cut.subarray(index * 4096, (index + 1) * 4096));

        await expect(backups.upload(Readable.from(chunks), at)).rejects.toThrow(/cut off/);

        expect(store.objects.size).toBe(0);
        expect(store.puts).toEqual([{ key: 'hourly/kanban-2026-12-15T20-21-07.123Z.tar.gz', error: expect.any(Error) }]);
    });

    it('stores nothing when the export has no manifest', async () => {
        const store = new MemoryStore();
        const tar = await bytesOf(writeTar([{ path: 'configs.json', bytes: new TextEncoder().encode('[]') }]));

        await expect(new Backups({ bucket: 'b', prefix: 'hourly' }, store).upload(Readable.from([tar]), at)).rejects.toThrow(/no manifest/);

        expect(store.objects.size).toBe(0);
    });

    it('stores nothing when a file doesn\'t match the manifest', async () => {
        const store = new MemoryStore();
        const encode = (text: string) => new TextEncoder().encode(text);
        const tar = await handmade([{ path: 'configs.json', bytes: encode('[1]') }], [{ path: 'configs.json', bytes: encode('[]') }]);

        await expect(new Backups({ bucket: 'b', prefix: 'hourly' }, store).upload(Readable.from([tar]), at)).rejects.toThrow(/doesn't match its manifest/);

        expect(store.objects.size).toBe(0);
        expect(store.puts[0]!.error).toBeDefined();
    });

    it('keeps two backups made in the same second apart', async () => {
        const { tar } = await exported();
        const store = new MemoryStore();
        const backups = new Backups({ bucket: 'b', prefix: 'hourly' }, store);

        const first = await backups.upload(Readable.from([tar]), new Date('2026-12-15T20:21:07.100Z'));
        const second = await backups.upload(Readable.from([tar]), new Date('2026-12-15T20:21:07.900Z'));

        expect(first.key).not.toBe(second.key);
        expect(store.objects.size).toBe(2);
        expect((await backups.list())[0]!.key).toBe(second.key);
    });

    it('stores nothing when the manifest isn\'t a kanban export\'s, or is of a newer version', async () => {
        const encode = (text: string) => new TextEncoder().encode(text);
        const files = [{ path: 'configs.json', bytes: encode('[]') }];

        for (const [change, message] of [
            [{ format: 'another-export' }, /isn't the manifest of a kanban export/],
            [{ version: 99 }, /version 99 of the format/],
        ] as const) {
            const store = new MemoryStore();
            const tar = await handmade(files, files, change as Partial<ArchiveManifest>);

            await expect(new Backups({ bucket: 'b', prefix: 'hourly' }, store).upload(Readable.from([tar]), at)).rejects.toThrow(message);
            expect(store.objects.size).toBe(0);
        }
    });

    it('fails the tar it hands on, rather than waiting forever, when the download breaks', async () => {
        const { tar } = await exported();
        const store = new MemoryStore();
        const backups = new Backups({ bucket: 'b', prefix: 'hourly' }, store);
        const { key } = await backups.upload(Readable.from([tar]), at);
        const body = store.objects.get(key)!.body;
        // the connection drops after part of the object
        store.get = async () => Readable.from((async function* () {
            yield body.subarray(0, Math.floor(body.length / 2));
            throw new Error('connection reset');
        })());

        const download = await backups.download();
        const read = bytesOf(download.tar);
        const timeout = new Promise((_resolve, reject) => setTimeout(() => reject(new Error('still waiting after 5 s')), 5_000));

        await expect(Promise.race([read, timeout])).rejects.toThrow(/connection reset/);
    });

    it('lists the backups under its prefix, newest first, leaving out other files', async () => {
        const store = new MemoryStore();
        const backups = new Backups({ bucket: 'b', prefix: 'hourly' }, store);

        for (const key of ['hourly/kanban-2026-12-15T09-00-00Z.tar.gz', 'hourly/kanban-2026-12-15T11-00-00Z.tar.gz', 'hourly/kanban-2026-12-15T10-00-00Z.tar.gz',
            'hourly/notes.txt', 'daily/kanban-2026-12-16T00-00-00Z.tar.gz', 'hourlyish/kanban-2026-12-17T00-00-00Z.tar.gz']) {
            await store.put(key, Readable.from([Buffer.from('x')]));
        }

        expect((await backups.list()).map((found) => found.key)).toEqual([
            'hourly/kanban-2026-12-15T11-00-00Z.tar.gz',
            'hourly/kanban-2026-12-15T10-00-00Z.tar.gz',
            'hourly/kanban-2026-12-15T09-00-00Z.tar.gz',
        ]);
    });

    it('downloads the latest backup, or the one named, unzipped, and restores it into an empty server', async () => {
        const { client, tar } = await exported();
        const store = new MemoryStore();
        const backups = new Backups({ bucket: 'b', prefix: 'hourly' }, store);
        const first = await backups.upload(Readable.from([tar]), new Date('2026-12-15T09:00:00Z'));
        await client.createTicket({ board: 'development', title: 'Later', priority: 2 });
        const latest = await backups.upload(await client.admin.export(), new Date('2026-12-15T10:00:00Z'));

        const named = await backups.download(first.key);
        expect(named.key).toBe(first.key);
        expect((await bytesOf(named.tar)).equals(tar)).toBe(true);

        const empty = await startTestServer();
        onTestFinished(() => empty.close());
        const restoring = await backups.download();
        expect(restoring.key).toBe(latest.key);
        expect(await new KanbanClient({ url: empty.url, token: empty.human }).admin.import(restoring.tar)).toMatchObject({ tickets: 4, attachments: 3 });
    });

    it('says when there is no backup to restore', async () => {
        const backups = new Backups({ bucket: 'b', prefix: 'hourly' }, new MemoryStore());

        await expect(backups.download()).rejects.toThrow(BackupError);
        await expect(backups.download()).rejects.toThrow('There is no backup under b/hourly/');
    });
});
