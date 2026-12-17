import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ARCHIVE_VERSION, checkArchivePath, parseManifest, readTar, writeTar, type ArchiveEntry } from '@kanban-agents/api';
import { tarOf, tempDir, text } from './support/archive.js';

async function read(bytes: Uint8Array, options?: { maxBytes?: number }): Promise<ArchiveEntry[]> {
    const entries: ArchiveEntry[] = [];

    // in small chunks, as a network would hand them over
    async function* chunks() {
        for (let at = 0; at < bytes.length; at += 777) {
            yield bytes.subarray(at, at + 777);
        }
    }

    for await (const entry of readTar(chunks(), options)) {
        entries.push({ path: entry.path, bytes: new Uint8Array(entry.bytes) });
    }

    return entries;
}

/** A tar of one file whose header is changed, with its checksum made right again. */
async function withHeader(change: (header: Uint8Array) => void): Promise<Uint8Array> {
    const bytes = new Uint8Array(await tarOf([{ path: 'placeholder.txt', bytes: text('hi') }]));
    const header = bytes.subarray(0, 512);
    change(header);
    header.fill(0x20, 148, 156);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.set(new TextEncoder().encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148);
    return bytes;
}

const setName = (name: string) => (header: Uint8Array) => {
    header.fill(0, 0, 100);
    header.set(new TextEncoder().encode(name), 0);
};

describe('the tar of an export', () => {
    it('reads back what it wrote, with long, nested and non-ASCII paths', async () => {
        const long = `tickets/DEV-1/attachments/${'deep/'.repeat(20)}file.md`;
        const entries: ArchiveEntry[] = [
            { path: 'configs.json', bytes: text('[]') },
            { path: long, bytes: text('long') },
            { path: 'tickets/DEV-1/attachments/notes-é.md', bytes: text('accent') },
            { path: 'empty.bin', bytes: new Uint8Array(0) },
            { path: 'block.bin', bytes: new Uint8Array(512).fill(7) },
            { path: 'odd.bin', bytes: new Uint8Array(1500).fill(9) },
        ];
        expect(new TextEncoder().encode(long).length).toBeGreaterThan(100);

        const bytes = await tarOf(entries);

        expect(bytes.length % 512).toBe(0);
        expect(await read(bytes)).toEqual(entries);
    });

    it('is a tar that tar lists', async () => {
        const which = spawnSync('tar', ['--version']);

        if (which.status !== 0) {
            return;
        }

        const long = `tickets/DEV-1/attachments/${'deep/'.repeat(20)}file.md`;
        const file = join(tempDir(), 'export.tar');
        fs.writeFileSync(file, await tarOf([{ path: 'configs.json', bytes: text('[]') }, { path: long, bytes: text('long') }]));

        expect(spawnSync('tar', ['-tf', file], { encoding: 'utf8' }).stdout.trim().split('\n')).toEqual(['configs.json', long]);
    });

    it('refuses an entry that isn\'t a file, such as a link', async () => {
        const link = await withHeader((header) => { header[156] = '2'.charCodeAt(0); });
        await expect(read(link)).rejects.toThrow(/isn't a file/);
    });

    it('refuses a path that leaves the folder', async () => {
        for (const name of ['../escape.txt', '/etc/passwd', 'a/../../b', 'a//b', 'a\\b']) {
            await expect(read(await withHeader(setName(name))), name).rejects.toThrow(/path that isn't allowed/);
        }

        expect(() => checkArchivePath('./x')).toThrow(/isn't allowed/);
        await expect(tarOf([{ path: '../x', bytes: text('') }])).rejects.toThrow(/isn't allowed/);
    });

    it('refuses a damaged or cut-off tar', async () => {
        const bytes = new Uint8Array(await tarOf([{ path: 'a.txt', bytes: new Uint8Array(2000).fill(1) }]));

        const damaged = bytes.slice();
        damaged[10] = 'x'.charCodeAt(0);
        await expect(read(damaged)).rejects.toThrow(/checksum is wrong/);

        await expect(read(bytes.subarray(0, 1200))).rejects.toThrow(/in the middle of a file/);
        await expect(read(bytes.subarray(0, bytes.length - 1024))).rejects.toThrow(/without its end marker/);
        await expect(read(bytes, { maxBytes: 1000 })).rejects.toThrow(/over 1000 bytes/);
    });

    it('hands a large file on in slices of at most 1 MB, which read back and list as one file', async () => {
        const large = new Uint8Array(3.5 * 1024 * 1024).map((_, index) => index % 251);
        const chunks: Uint8Array[] = [];

        for await (const chunk of writeTar([{ path: 'tickets/DEV-1/attachments/large.bin', bytes: large }])) {
            chunks.push(chunk);
        }

        expect(Math.max(...chunks.map((chunk) => chunk.length))).toBeLessThanOrEqual(1024 * 1024);
        // the header, four slices of the file, and the end marker
        expect(chunks).toHaveLength(6);

        const bytes = Buffer.concat(chunks);
        const [entry] = await read(bytes);
        expect(Buffer.from(entry!.bytes).equals(Buffer.from(large))).toBe(true);

        if (spawnSync('tar', ['--version']).status === 0) {
            const file = join(tempDir(), 'large.tar');
            fs.writeFileSync(file, bytes);
            expect(spawnSync('tar', ['-tvf', file], { encoding: 'utf8' }).stdout).toMatch(/3670016 .*tickets\/DEV-1\/attachments\/large\.bin/);
        }
    });

    it('asks for each entry only when the reader wants more', async () => {
        let asked = 0;

        function* entries(): Generator<ArchiveEntry> {
            for (let i = 0; i < 5; i++) {
                asked += 1;
                yield { path: `f${i}`, bytes: text(String(i)) };
            }
        }

        const tar = writeTar(entries());
        await tar.next();
        await tar.next();

        expect(asked).toBe(1);
    });
});

describe('the manifest of an export', () => {
    const manifest = (change: Record<string, unknown> = {}) => text(JSON.stringify({
        format: 'kanban-agents-export',
        version: ARCHIVE_VERSION,
        exportedAt: '2026-01-01T00:00:00.000Z',
        exportedBy: 'human',
        counts: { configs: 0, tokens: 0, tickets: 0, attachments: 0, runs: 0, log: 0 },
        files: [{ path: 'configs.json', bytes: 2, sha256: 'a'.repeat(64) }],
        ...change,
    }));

    it('reads one of a kanban export, in a version it knows', () => {
        expect(parseManifest(manifest())).toMatchObject({ version: ARCHIVE_VERSION, files: [{ path: 'configs.json' }] });
    });

    it('refuses one that isn\'t a kanban export\'s, is of a newer version, or names a path that leaves the folder', () => {
        expect(() => parseManifest(text('not json'))).toThrow(/isn't JSON/);
        expect(() => parseManifest(manifest({ format: 'another-export' }))).toThrow(/isn't the manifest of a kanban export/);
        expect(() => parseManifest(manifest({ files: 'all of them' }))).toThrow(/isn't the manifest of a kanban export/);
        expect(() => parseManifest(manifest({ version: ARCHIVE_VERSION + 1 }))).toThrow(new RegExp(`version ${ARCHIVE_VERSION + 1} of the format.*upgrade kanban`));
        expect(() => parseManifest(manifest({ version: '1' }))).toThrow(/version 1 of the format/);
        expect(() => parseManifest(manifest({ files: [{ path: '../outside', bytes: 0, sha256: '' }] }))).toThrow(/isn't allowed/);
    });
});
