import { createHash } from 'node:crypto';

/**
 * An export of a server: a tar of plain files, in this order, so an import can write each as it arrives.
 *
 * - configs.json: every board config that was applied, oldest first
 * - counters.json: the last ticket number of each prefix
 * - tokens.json: the owner's and the dispatchers' tokens, with the hash of their secrets
 * - tickets/<ID>/ticket.json, ticket.md and attachments/<name>: each ticket, its markdown and its attachments
 * - runs/<n>.jsonl: every run with its models, one JSON object per line, oldest first
 * - log/<n>.jsonl: every ticket's log, in the order it was written
 * - manifest.json: last, with the size and sha256 of every file before it. An export without one was cut off
 */
export const ARCHIVE_FORMAT = 'kanban-agents-export';
export const ARCHIVE_VERSION = 1;
export const MANIFEST = 'manifest.json';
/** The largest file in an archive. The same as the largest markdown or attachment a board config allows. */
export const MAX_ARCHIVE_FILE_BYTES = 64 * 1024 * 1024;
/** A file under log/ is started once the one before reaches this size. */
export const LOG_BYTES_PER_FILE = 8 * 1024 * 1024;

export type ArchiveFile = { path: string; bytes: number; sha256: string };

export type ArchiveManifest = {
    format: typeof ARCHIVE_FORMAT;
    version: number;
    exportedAt: string;
    exportedBy: string;
    counts: { configs: number; tokens: number; tickets: number; attachments: number; runs: number; log: number };
    /** In the order they are in the archive. */
    files: ArchiveFile[];
};

export type ArchiveEntry = { path: string; bytes: Uint8Array };

export class ArchiveError extends Error {
    override name = 'ArchiveError';
}

export function sha256(bytes: Uint8Array): string {
    return createHash('sha256').update(bytes).digest('hex');
}

/**
 * A path in an archive: relative, with / between parts, and none of them empty, . or .., so unpacking it can't
 * leave the folder it is unpacked into.
 */
export function checkArchivePath(path: string): string {
    const parts = path.split('/');

    if (path === '' || path.includes('\\') || path.includes('\0') || parts.some((part) => part === '' || part === '.' || part === '..')) {
        throw new ArchiveError(`The archive has a path that isn't allowed: ${JSON.stringify(path)}`);
    }

    return path;
}

/** The manifest, checked to be one of a kanban export, in a version this code reads. */
export function parseManifest(bytes: Uint8Array): ArchiveManifest {
    let manifest: ArchiveManifest;

    try {
        manifest = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
        throw new ArchiveError(`${MANIFEST} isn't JSON`);
    }

    if (manifest?.format !== ARCHIVE_FORMAT || ! Array.isArray(manifest.files)) {
        throw new ArchiveError(`${MANIFEST} isn't the manifest of a kanban export`);
    }

    if (! Number.isInteger(manifest.version) || manifest.version > ARCHIVE_VERSION) {
        throw new ArchiveError(`The export is version ${manifest.version} of the format, and this reads up to ${ARCHIVE_VERSION}: upgrade kanban`);
    }

    manifest.files.forEach((file) => checkArchivePath(file.path));
    return manifest;
}

const BLOCK = 512;
const SLICE = 1024 * 1024;
const encoder = new TextEncoder();

/** A tar, as POSIX pax, which any tar reads. Pull-based: each entry is only asked for when the reader wants more. */
export async function* writeTar(entries: AsyncIterable<ArchiveEntry> | Iterable<ArchiveEntry>, mtime = new Date()): AsyncGenerator<Uint8Array> {
    const seconds = Math.floor(mtime.getTime() / 1000);

    for await (const entry of entries) {
        const path = checkArchivePath(entry.path);
        const name = encoder.encode(path);

        // a path that doesn't fit the header's 100 bytes, or isn't ASCII, goes in a pax header before it
        if (name.length > 100 || /[^\x20-\x7e]/.test(path)) {
            const record = paxRecord('path', path);
            yield header({ name: 'PaxHeader', size: record.length, type: 'x', mtime: seconds });
            yield padded(record);
        }

        yield header({ name: path.length <= 100 ? path : path.slice(0, 100), size: entry.bytes.length, type: '0', mtime: seconds });

        // in slices, so a reader that limits what it buffers by bytes can
        const data = padded(entry.bytes);

        for (let at = 0; at < data.length; at += SLICE) {
            yield data.subarray(at, at + SLICE);
        }
    }

    yield new Uint8Array(BLOCK * 2);
}

/**
 * The files of a tar, one at a time, as its chunks arrive. Only regular files, folders (skipped) and pax headers
 * for paths are taken: a link or a device is refused. Each file is read whole, up to maxBytes.
 */
export async function* readTar(chunks: AsyncIterable<Uint8Array>, { maxBytes = MAX_ARCHIVE_FILE_BYTES }: { maxBytes?: number } = {}): AsyncGenerator<ArchiveEntry> {
    const buffer = new Buffered(chunks);
    let paxPath: string | undefined;

    for (;;) {
        const block = await buffer.read(BLOCK);

        if (block === undefined) {
            throw new ArchiveError('The archive ends without its end marker: it was cut off');
        }

        if (block.every((byte) => byte === 0)) {
            return;
        }

        const field = (start: number, length: number) => {
            const bytes = block.subarray(start, start + length);
            const end = bytes.indexOf(0);
            return new TextDecoder().decode(end === -1 ? bytes : bytes.subarray(0, end));
        };
        const sum = block.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);

        if (parseInt(field(148, 8).trim(), 8) !== sum) {
            throw new ArchiveError('The archive is damaged: a header\'s checksum is wrong');
        }

        const size = parseInt(field(124, 12).trim() || '0', 8);
        const type = field(156, 1) || '0';
        const prefix = field(345, 155);
        const name = prefix === '' ? field(0, 100) : `${prefix}/${field(0, 100)}`;

        if (! Number.isSafeInteger(size) || size < 0 || size > maxBytes) {
            throw new ArchiveError(`The archive has a file over ${maxBytes} bytes: ${paxPath ?? name}`);
        }

        const data = await buffer.read(size);
        const padding = (BLOCK - (size % BLOCK)) % BLOCK;

        if (data === undefined || (padding > 0 && await buffer.read(padding) === undefined)) {
            throw new ArchiveError('The archive ends in the middle of a file: it was cut off');
        }

        if (type === 'x') {
            paxPath = parsePax(data).path ?? paxPath;
        } else if (type === '0' || type === '7') {
            yield { path: checkArchivePath(paxPath ?? name), bytes: data };
            paxPath = undefined;
        } else if (type === '5') {
            paxPath = undefined;
        } else if (type !== 'g') {
            throw new ArchiveError(`The archive has an entry that isn't a file: ${paxPath ?? name}`);
        }
    }
}

function header({ name, size, type, mtime }: { name: string; size: number; type: string; mtime: number }): Uint8Array {
    const block = new Uint8Array(BLOCK);
    const put = (start: number, length: number, value: string) => block.set(encoder.encode(value).subarray(0, length), start);
    const octal = (value: number, length: number) => value.toString(8).padStart(length - 1, '0');

    put(0, 100, name);
    put(100, 8, '0000644');
    put(108, 8, '0000000');
    put(116, 8, '0000000');
    put(124, 12, octal(size, 12));
    put(136, 12, octal(mtime, 12));
    put(148, 8, '        ');
    put(156, 1, type);
    put(257, 6, 'ustar');
    put(263, 2, '00');

    const sum = block.reduce((total, byte) => total + byte, 0);
    put(148, 8, `${octal(sum, 7)}\0`);

    return block;
}

function padded(bytes: Uint8Array): Uint8Array {
    const padding = (BLOCK - (bytes.length % BLOCK)) % BLOCK;

    if (padding === 0) {
        return bytes;
    }

    const block = new Uint8Array(bytes.length + padding);
    block.set(bytes);
    return block;
}

/** "<length> <key>=<value>\n", where the length counts itself. */
function paxRecord(key: string, value: string): Uint8Array {
    const body = ` ${key}=${value}\n`;
    const bytes = encoder.encode(body).length;
    let length = bytes + 1;

    while (String(length).length + bytes !== length) {
        length = String(length).length + bytes;
    }

    return encoder.encode(`${length}${body}`);
}

function parsePax(bytes: Uint8Array): Record<string, string> {
    const records: Record<string, string> = {};
    const text = Buffer.from(bytes);
    let at = 0;

    while (at < text.length) {
        const space = text.indexOf(0x20, at);
        const length = Number(text.subarray(at, space).toString('ascii'));

        if (space === -1 || ! Number.isSafeInteger(length) || length <= 0) {
            throw new ArchiveError('The archive is damaged: a pax header can\'t be read');
        }

        const record = text.subarray(space + 1, at + length - 1).toString('utf8');
        const equals = record.indexOf('=');
        records[record.slice(0, equals)] = record.slice(equals + 1);
        at += length;
    }

    return records;
}

/** Reads exact numbers of bytes from a stream of chunks. */
class Buffered {
    private readonly iterator: AsyncIterator<Uint8Array>;
    private chunks: Uint8Array[] = [];
    private length = 0;

    constructor(source: AsyncIterable<Uint8Array>) {
        this.iterator = source[Symbol.asyncIterator]();
    }

    /** Exactly n bytes, or undefined if the stream ends first. */
    async read(n: number): Promise<Uint8Array | undefined> {
        while (this.length < n) {
            const next = await this.iterator.next();

            if (next.done) {
                return undefined;
            }

            this.chunks.push(next.value);
            this.length += next.value.length;
        }

        const joined = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
        const result = joined.subarray(0, n);
        const rest = joined.subarray(n);
        this.chunks = rest.length === 0 ? [] : [rest];
        this.length = rest.length;

        return result;
    }
}
