import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkArchivePath, readTar, writeTar, type ArchiveEntry } from '@kanban-agents/api';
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
