import * as fs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
    ARCHIVE_FORMAT, ArchiveError, checkArchivePath, MANIFEST, readTar, sha256, writeTar,
    type ArchiveEntry, type ArchiveManifest,
} from '@kanban-agents/client';

/**
 * Unpacks an export into a new folder. It is written to a folder next to it first and only renamed into place once
 * every file matches the manifest, so the folder is never half an export.
 */
export async function unpackExport(chunks: AsyncIterable<Uint8Array>, dir: string): Promise<ArchiveManifest> {
    refuseExisting(dir);
    const partial = join(dirname(dir), `.${basename(dir)}.partial-${process.pid}`);
    fs.rmSync(partial, { recursive: true, force: true });
    fs.mkdirSync(partial, { recursive: true });

    try {
        const written: { path: string; bytes: number; sha256: string }[] = [];
        let manifest: ArchiveManifest | undefined;

        for await (const { path, bytes } of readTar(chunks)) {
            if (manifest !== undefined) {
                throw new ArchiveError(`The export has ${path} after its manifest`);
            }

            fs.mkdirSync(dirname(join(partial, path)), { recursive: true });
            fs.writeFileSync(join(partial, path), bytes, { flag: 'wx' });

            if (path === MANIFEST) {
                manifest = parseManifest(bytes);
            } else {
                written.push({ path, bytes: bytes.length, sha256: sha256(bytes) });
            }
        }

        if (manifest === undefined) {
            throw new ArchiveError('The export has no manifest: it was cut off');
        }

        if (! sameFiles(manifest, written)) {
            throw new ArchiveError('The export doesn\'t match its manifest: it was damaged on the way');
        }

        refuseExisting(dir);
        fs.rmSync(dir, { recursive: true, force: true });
        fs.renameSync(partial, dir);
        return manifest;
    } catch (error) {
        fs.rmSync(partial, { recursive: true, force: true });
        throw error;
    }
}

/**
 * An export folder as a tar, in the manifest's order, with the manifest last. Every file is checked against the
 * manifest first, so a folder that was changed is refused before anything is sent.
 */
export function packExport(dir: string): { manifest: ArchiveManifest; tar: ReadableStream<Uint8Array> } {
    const manifest = readManifest(dir);

    for (const file of manifest.files) {
        const bytes = readFile(dir, file.path);

        if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) {
            throw new ArchiveError(`${join(dir, file.path)} differs from the manifest: it was changed since the export`);
        }
    }

    function* entries(): Generator<ArchiveEntry> {
        for (const file of manifest.files) {
            yield { path: file.path, bytes: readFile(dir, file.path) };
        }

        yield { path: MANIFEST, bytes: readFile(dir, MANIFEST) };
    }

    return { manifest, tar: ReadableStream.from(writeTar(entries(), new Date(manifest.exportedAt))) };
}

export function readManifest(dir: string): ArchiveManifest {
    return parseManifest(readFile(dir, MANIFEST));
}

function readFile(dir: string, path: string): Uint8Array {
    try {
        return fs.readFileSync(join(dir, checkArchivePath(path)));
    } catch (error) {
        throw error instanceof ArchiveError ? error : new ArchiveError(`Can't read ${join(dir, path)}: ${(error as Error).message}`);
    }
}

function parseManifest(bytes: Uint8Array): ArchiveManifest {
    let manifest: ArchiveManifest;

    try {
        manifest = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
        throw new ArchiveError(`${MANIFEST} isn't JSON`);
    }

    if (manifest?.format !== ARCHIVE_FORMAT || ! Array.isArray(manifest.files)) {
        throw new ArchiveError(`${MANIFEST} isn't the manifest of a kanban export`);
    }

    manifest.files.forEach((file) => checkArchivePath(file.path));
    return manifest;
}

function sameFiles(manifest: ArchiveManifest, written: { path: string; bytes: number; sha256: string }[]): boolean {
    return manifest.files.length === written.length
        && manifest.files.every((file, index) => file.path === written[index]!.path && file.bytes === written[index]!.bytes && file.sha256 === written[index]!.sha256);
}

/** An export goes into a new folder, or an empty one, never over another. */
function refuseExisting(dir: string): void {
    if (fs.existsSync(dir) && (! fs.statSync(dir).isDirectory() || fs.readdirSync(dir).length > 0)) {
        throw new ArchiveError(`${dir} exists and isn't an empty folder`);
    }
}
