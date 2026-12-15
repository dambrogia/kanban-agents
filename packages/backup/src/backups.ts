import { pipeline, Readable } from 'node:stream';
import { createGunzip, createGzip } from 'node:zlib';
import { ArchiveError, MANIFEST, parseManifest, readTar, sha256, type ArchiveManifest } from '@kanban-agents/client';
import type { BackupConfig } from './config.js';
import { S3Store, type ObjectStore } from './store.js';

export type BackupInfo = { key: string; bytes: number; modifiedAt: string };

export type Uploaded = BackupInfo & { manifest: ArchiveManifest };

export class BackupError extends Error {
    override name = 'BackupError';
}

const SUFFIX = '.tar.gz';

/**
 * Backups of a kanban server: its export, gzipped, as <prefix>/kanban-<time>.tar.gz. The names sort by time, so
 * the last one is the latest.
 */
export class Backups {
    constructor(private readonly config: BackupConfig, private readonly store: ObjectStore = new S3Store(config)) {}

    /**
     * Uploads an export as it arrives from the server. The export is checked on the way, against its manifest: if
     * it was cut off or damaged, the upload fails and leaves nothing.
     */
    async upload(tar: AsyncIterable<Uint8Array>, at = new Date()): Promise<Uploaded> {
        // to the millisecond, so two in the same second don't overwrite each other
        const key = `${this.config.prefix}/kanban-${at.toISOString().replace(/:/g, '-')}${SUFFIX}`;
        const checked = checkedExport(tar);
        const source = Readable.from(checked.chunks);
        const body = source.pipe(createGzip());
        // pipe doesn't pass on errors: a damaged export has to reach the upload, so it aborts
        source.on('error', (error) => body.destroy(error));
        const { bytes } = await this.store.put(key, body);
        const manifest = await checked.manifest;

        return { key, bytes, modifiedAt: at.toISOString(), manifest };
    }

    /** The backups under the prefix, newest first. */
    async list(): Promise<BackupInfo[]> {
        const objects = await this.store.list(`${this.config.prefix}/`);
        return objects.filter((found) => found.key.endsWith(SUFFIX)).sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
    }

    /** A backup's export, unzipped, as it downloads: the one named, or the latest under the prefix. */
    async download(key?: string): Promise<{ key: string; tar: ReadableStream<Uint8Array> }> {
        const chosen = key ?? (await this.list())[0]?.key;

        if (chosen === undefined) {
            throw new BackupError(`There is no backup under ${this.config.bucket}/${this.config.prefix}/`);
        }

        // pipeline passes a failed download on, so whatever reads the tar fails instead of waiting forever
        const body = pipeline(await this.store.get(chosen), createGunzip(), () => {});
        return { key: chosen, tar: Readable.toWeb(body) as ReadableStream<Uint8Array> };
    }
}

/**
 * Passes an export's chunks on while reading it as a tar beside them, checking each file against the manifest.
 * The chunks fail at their end if the export doesn't hold up, so whatever reads them fails too.
 */
function checkedExport(source: AsyncIterable<Uint8Array>): { chunks: AsyncGenerator<Uint8Array>; manifest: Promise<ArchiveManifest> } {
    const queue = new Queue<Uint8Array>();
    let failure: { error: unknown } | undefined;
    const manifest = checkTar(queue);
    manifest.catch((error: unknown) => {
        failure = { error };
    });

    async function* chunks(): AsyncGenerator<Uint8Array> {
        for await (const chunk of source) {
            // stops as soon as the check fails, rather than at the end
            if (failure !== undefined) {
                throw failure.error;
            }

            queue.push(chunk);
            yield chunk;
        }

        queue.end();
        await manifest;
    }

    return { chunks: chunks(), manifest };
}

async function checkTar(chunks: AsyncIterable<Uint8Array>): Promise<ArchiveManifest> {
    const files: { path: string; bytes: number; sha256: string }[] = [];
    let manifest: ArchiveManifest | undefined;

    for await (const { path, bytes } of readTar(chunks)) {
        if (manifest !== undefined) {
            throw new ArchiveError(`The export has ${path} after its manifest`);
        }

        if (path === MANIFEST) {
            manifest = parseManifest(bytes);
        } else {
            files.push({ path, bytes: bytes.length, sha256: sha256(bytes) });
        }
    }

    if (manifest === undefined) {
        throw new ArchiveError('The export has no manifest: it was cut off');
    }

    const same = manifest.files.length === files.length
        && manifest.files.every((file, index) => file.path === files[index]!.path && file.bytes === files[index]!.bytes && file.sha256 === files[index]!.sha256);

    if (! same) {
        throw new ArchiveError('The export doesn\'t match its manifest: it was damaged on the way');
    }

    return manifest;
}

/** Chunks handed from one reader to another, in order. */
class Queue<T> implements AsyncIterable<T> {
    private readonly items: T[] = [];
    private ended = false;
    private wake: (() => void) | undefined;

    push(item: T): void {
        this.items.push(item);
        this.wake?.();
    }

    end(): void {
        this.ended = true;
        this.wake?.();
    }

    async *[Symbol.asyncIterator](): AsyncGenerator<T> {
        for (;;) {
            if (this.items.length > 0) {
                yield this.items.shift()!;
            } else if (this.ended) {
                return;
            } else {
                await new Promise<void>((resolve) => {
                    this.wake = resolve;
                });
                this.wake = undefined;
            }
        }
    }
}
