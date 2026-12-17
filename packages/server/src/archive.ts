import { z } from 'zod';
import {
    ARCHIVE_FORMAT, ARCHIVE_VERSION, ArchiveError, LOG_BYTES_PER_FILE, MANIFEST, readTar, sha256, writeTar,
    type ArchiveEntry, type ArchiveFile, type ArchiveManifest, type ImportedInfo,
} from '@kanban-agents/api';
import {
    Board, checkAttachmentName, ConflictError, InvalidError, numberOf, RUN_OUTCOMES, validateConfig, validateTicket,
    type AttachmentInfo, type Storage, type StoredLog, type Ticket, type TicketMeta, type Tx,
} from '@kanban-agents/core';

const encoder = new TextEncoder();
/** Log records read at a time. */
const LOG_BATCH = 1_000;
const json = (value: unknown) => encoder.encode(`${JSON.stringify(value, null, 2)}\n`);

/**
 * The whole server as a tar, as one consistent state: every board config, the board counters, the owner's and the
 * dispatchers' tokens, every ticket with its markdown and attachments, every run, and every log. Agent tokens are left out:
 * they only last one run. So are the outbox and the workers lease, which belong to this server's process.
 */
export function exportArchive(storage: Storage, exportedBy: string): ReadableStream<Uint8Array> {
    const exportedAt = new Date();

    return pushStream(async (write) => {
        await storage.longRead(async (tx) => {
            for await (const chunk of writeTar(entries(tx, exportedBy, exportedAt), exportedAt)) {
                await write(chunk);
            }
        });
    });
}

async function* entries(tx: Tx, exportedBy: string, exportedAt: Date): AsyncGenerator<ArchiveEntry> {
    const files: ArchiveFile[] = [];
    const counts = { configs: 0, tokens: 0, tickets: 0, attachments: 0, runs: 0, log: 0 };
    const file = (path: string, bytes: Uint8Array): ArchiveEntry => {
        files.push({ path, bytes: bytes.length, sha256: sha256(bytes) });
        return { path, bytes };
    };

    const configs = await tx.exports.configs();
    counts.configs = configs.length;
    yield file('configs.json', json(configs));
    yield file('counters.json', json(await tx.exports.counters()));

    const tokens = (await tx.exports.tokens()).filter((token) => token.role !== 'agent');
    counts.tokens = tokens.length;
    yield file('tokens.json', json(tokens));

    for (const id of sortIds(await tx.exports.ticketIds())) {
        const ticket = (await tx.ticket(id))!;
        const attachments = await tx.attachments(id);
        const { content, ...meta } = ticket;
        counts.tickets += 1;
        yield file(`tickets/${id}/ticket.json`, json({ ...meta, attachments }));
        yield file(`tickets/${id}/ticket.md`, encoder.encode(content));

        for (const info of attachments) {
            const found = await tx.attachment(id, info.name);
            counts.attachments += 1;
            yield file(`tickets/${id}/attachments/${info.name}`, found!.bytes);
        }
    }

    // in files of about LOG_BYTES_PER_FILE, so none comes near the largest file an archive takes
    const jsonl = async function* (dir: string, records: AsyncIterable<unknown>, counted: () => void): AsyncGenerator<ArchiveEntry> {
        let lines: Uint8Array[] = [];
        let size = 0;
        let part = 0;
        const flush = () => {
            part += 1;
            const bytes = Buffer.concat(lines);
            lines = [];
            size = 0;
            return file(`${dir}/${String(part).padStart(6, '0')}.jsonl`, bytes);
        };

        for await (const record of records) {
            const line = encoder.encode(`${JSON.stringify(record)}\n`);

            if (size > 0 && size + line.length > LOG_BYTES_PER_FILE) {
                yield flush();
            }

            lines.push(line);
            size += line.length;
            counted();
        }

        if (size > 0) {
            yield flush();
        }
    };

    const runs = async function* () {
        for (let after: { startedAt: string; id: string } | undefined; ;) {
            const found = await tx.exports.runs(after, LOG_BATCH);

            if (found.length === 0) {
                return;
            }

            after = found.at(-1)!;
            yield* found;
        }
    };
    const log = async function* () {
        for (let after = 0; ;) {
            const records = await tx.exports.log(after, LOG_BATCH);

            if (records.length === 0) {
                return;
            }

            after = records.at(-1)!.seq;

            for (const { seq: _seq, ...record } of records) {
                yield record;
            }
        }
    };

    yield* jsonl('runs', runs(), () => { counts.runs += 1; });
    yield* jsonl('log', log(), () => { counts.log += 1; });

    const manifest: ArchiveManifest = { format: ARCHIVE_FORMAT, version: ARCHIVE_VERSION, exportedAt: exportedAt.toISOString(), exportedBy, counts, files };
    yield { path: MANIFEST, bytes: json(manifest) };
}

/** By prefix, then by number, so DEV-2 comes before DEV-10. */
function sortIds(ids: string[]): string[] {
    const prefix = (id: string) => id.slice(0, id.lastIndexOf('-'));
    return [...ids].sort((a, b) => (prefix(a) < prefix(b) ? -1 : prefix(a) > prefix(b) ? 1 : numberOf(a) - numberOf(b)));
}

const date = z.iso.datetime();
const configsSchema = z.array(z.strictObject({ version: z.int().positive(), config: z.unknown(), appliedBy: z.string(), appliedAt: date }));
const countersSchema = z.record(z.string(), z.int().nonnegative());
const tokensSchema = z.array(z.strictObject({
    id: z.string().min(1),
    name: z.string().min(1),
    role: z.enum(['human', 'dispatcher', 'agent']),
    scope: z.strictObject({ ticket: z.string(), agent: z.string(), run: z.string(), holdAt: z.string() }).nullable(),
    // older exports have none: every board
    boards: z.array(z.string()).nullable().default(null),
    createdBy: z.string().nullable(),
    createdAt: date,
    expiresAt: date.nullable(),
    revokedAt: date.nullable(),
    lastSeenAt: date.nullable(),
    secretHash: z.string().regex(/^[0-9a-f]{64}$/),
}));
const attachmentsSchema = z.array(z.strictObject({ name: z.string(), bytes: z.int().nonnegative(), sha256: z.string().regex(/^[0-9a-f]{64}$/), isText: z.boolean(), updatedAt: date }));
const logSchema = z.strictObject({
    ticket: z.string(),
    board: z.string(),
    entry: z.looseObject({ at: date, type: z.string().min(1) }),
    activity: z.looseObject({ at: date, ticket: z.string(), type: z.string() }).nullable(),
});
const nullableText = z.string().nullable();
const nullableInt = z.int().nonnegative().nullable();
const runSchema = z.strictObject({
    id: z.string().min(1),
    ticket: z.string(),
    board: z.string(),
    dispatcher: z.string(),
    holder: z.string(),
    startStatus: z.string(),
    agent: nullableText,
    model: nullableText,
    attempt: nullableInt,
    startedAt: date,
    endedAt: date.nullable(),
    endStatus: nullableText,
    outcome: z.enum(RUN_OUTCOMES).nullable(),
    agentMs: nullableInt,
    apiMs: nullableInt,
    turns: nullableInt,
    sessionId: nullableText,
    inputTokens: nullableInt,
    outputTokens: nullableInt,
    cacheReadTokens: nullableInt,
    cacheWriteTokens: nullableInt,
    costUsd: z.number().nonnegative().nullable(),
    models: z.array(z.strictObject({
        model: z.string(),
        input: z.int().nonnegative(),
        output: z.int().nonnegative(),
        cacheRead: z.int().nonnegative(),
        cacheWrite: z.int().nonnegative(),
        costUsd: z.number().nonnegative(),
    })),
});
const manifestSchema = z.strictObject({
    format: z.literal(ARCHIVE_FORMAT),
    version: z.int().positive(),
    exportedAt: date,
    exportedBy: z.string(),
    counts: z.strictObject({ configs: z.int(), tokens: z.int(), tickets: z.int(), attachments: z.int(), runs: z.int(), log: z.int() }),
    files: z.array(z.strictObject({ path: z.string(), bytes: z.int().nonnegative(), sha256: z.string() })),
});

/** The files that come once, in this order, before the tickets. */
const HEAD = ['configs.json', 'counters.json', 'tokens.json'] as const;

/** A ticket while its files arrive: its markdown, then its attachments. */
type Pending = { meta: TicketMeta; attachments: Map<string, AttachmentInfo>; inserted: boolean };

/**
 * Restores an export into an empty server, in one transaction, as the tar arrives: it either all goes in, or none
 * of it does. Every file is checked against the manifest, which comes last, so an export that was cut off or
 * changed is refused. A ticket that was held by a run is restored without the run: no hold, no pending move and
 * not taken, so a dispatcher picks it up again.
 */
export async function importArchive(storage: Storage, chunks: AsyncIterable<Uint8Array>): Promise<ImportedInfo> {
    try {
        return await storage.transaction(async (tx) => {
            if (! await tx.exports.empty()) {
                throw new ConflictError('The server already has tickets, board counters or a board config. An export only goes into an empty one');
            }

            return await restore(tx, idle(chunks, IDLE_MS));
        });
    } catch (error) {
        if (error instanceof ArchiveError) {
            throw new InvalidError(error.message, { cause: error });
        }

        throw error;
    }
}

/**
 * An import holds the store's write lock while it reads the upload, so one that stops sending is given up after
 * this long without a byte, and rolled back, rather than keeping every other write waiting.
 */
const IDLE_MS = 60_000;

/** The chunks, failing once none arrives for ms. The clock only runs while waiting for one. */
async function* idle(chunks: AsyncIterable<Uint8Array>, ms: number): AsyncGenerator<Uint8Array> {
    const iterator = chunks[Symbol.asyncIterator]();

    try {
        for (;;) {
            let timer: NodeJS.Timeout | undefined;
            const timeout = new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new ArchiveError(`No data came for ${ms / 1000} s, so the import was given up and nothing was kept`)), ms);
            });
            const next = await Promise.race([iterator.next(), timeout]).finally(() => clearTimeout(timer));

            if (next.done) {
                return;
            }

            yield next.value;
        }
    } finally {
        // not waited for: a read may still be pending, after a timeout
        Promise.resolve(iterator.return?.()).catch(() => {});
    }
}

async function restore(tx: Tx, chunks: AsyncIterable<Uint8Array>): Promise<ImportedInfo> {
    const files: ArchiveFile[] = [];
    /** The boards of the last config, which every ticket has to fit. */
    let boards: Board[] = [];
    /** Each ticket's board, which its log records have to name. */
    const boardOf = new Map<string, string>();
    const counts = { configs: 0, tokens: 0, tickets: 0, attachments: 0, runs: 0, log: 0 };
    const tickets = new Set<string>();
    let counters: Record<string, number> = {};
    let head = 0;
    let pending: Pending | undefined;
    let runsStarted = false;
    let logStarted = false;
    let manifest: ArchiveManifest | undefined;

    /** The ticket is complete: its markdown came, and every attachment it lists. */
    const finish = () => {
        if (pending !== undefined && (! pending.inserted || pending.attachments.size > 0)) {
            const missing = pending.inserted ? `the attachments ${[...pending.attachments.keys()].join(', ')}` : 'its markdown';
            throw new ArchiveError(`The export lacks ${missing} of ${pending.meta.id}`);
        }

        pending = undefined;
    };

    for await (const { path, bytes } of readTar(chunks)) {
        if (manifest !== undefined) {
            throw new ArchiveError(`The export has ${path} after its manifest`);
        }

        if (path === MANIFEST) {
            finish();
            manifest = parse(path, bytes, manifestSchema) as ArchiveManifest;
            continue;
        }

        files.push({ path, bytes: bytes.length, sha256: sha256(bytes) });
        const ticketFile = /^tickets\/([^/]+)\/(ticket\.json|ticket\.md|attachments\/(.+))$/.exec(path);

        if (head < HEAD.length) {
            if (path !== HEAD[head]) {
                throw new ArchiveError(`The export has ${path} where ${HEAD[head]} should be`);
            }

            if (path === 'configs.json') {
                const configs = parse(path, bytes, configsSchema);

                if (configs.length > 0) {
                    boards = Board.all(validateConfig(configs.at(-1)!.config));
                }

                for (const config of configs) {
                    await tx.exports.putConfig(config);
                }

                counts.configs = configs.length;
            } else if (path === 'counters.json') {
                counters = parse(path, bytes, countersSchema);

                for (const [prefix, last] of Object.entries(counters)) {
                    await tx.exports.putCounter(prefix, last);
                }
            } else {
                // agent tokens only last one run, which is gone
                for (const { secretHash, ...token } of parse(path, bytes, tokensSchema).filter((found) => found.role !== 'agent')) {
                    if (await tx.tokens.byId(token.id) !== undefined || await tx.tokens.bySecret(secretHash) !== undefined) {
                        throw new ConflictError(`The server already has the token ${token.name} (${token.id}), or one with its secret. Import into a server without it`);
                    }

                    await tx.tokens.insert(token, secretHash);
                    counts.tokens += 1;
                }
            }

            head += 1;
        } else if (ticketFile !== null && ! runsStarted && ! logStarted) {
            const [, id, kind, attachment] = ticketFile as unknown as [string, string, string, string | undefined];

            if (kind === 'ticket.json') {
                finish();
                const { attachments, ...meta } = parse(path, bytes, z.looseObject({ attachments: attachmentsSchema }));

                if (meta.id !== id || tickets.has(id)) {
                    throw new ArchiveError(`${path} is not the ticket its folder names, or comes twice`);
                }

                pending = { meta: meta as unknown as TicketMeta, attachments: new Map(attachments.map((info) => [info.name, info])), inserted: false };
            } else if (pending?.meta.id !== id) {
                throw new ArchiveError(`The export has ${path} before its ticket.json`);
            } else if (kind === 'ticket.md') {
                if (pending.inserted) {
                    throw new ArchiveError(`The export has ${path} twice`);
                }

                const ticket = withoutRun(validateTicket({ ...pending.meta, content: decode(path, bytes) } as Ticket));
                const board = boards.find((found) => found.id === ticket.board);

                // as the config dropping a board or status a ticket is in would be refused, so is a ticket that doesn't fit it
                if (board === undefined || ! board.isTicketId(ticket.id) || ! board.hasStatus(ticket.status)) {
                    throw new ArchiveError(`${ticket.id} doesn't fit the last config in configs.json: its board ${ticket.board}, its prefix or its status ${ticket.status} isn't there`);
                }

                const counter = counters[board.prefix];

                if (counter === undefined || counter < numberOf(ticket.id)) {
                    throw new ArchiveError(`${ticket.id} is past its prefix's counter in counters.json, which would give its number again`);
                }

                await tx.insert(ticket, []);
                pending.inserted = true;
                tickets.add(id);
                boardOf.set(id, ticket.board);
                counts.tickets += 1;
            } else {
                const info = pending.attachments.get(attachment!);
                checkAttachmentName(attachment!);

                if (! pending.inserted || info === undefined || info.sha256 !== sha256(bytes)) {
                    throw new ArchiveError(`${path} isn't listed in its ticket.json, or its sha256 differs`);
                }

                await tx.putAttachment(id, attachment!, bytes, info.updatedAt);
                pending.attachments.delete(attachment!);
                counts.attachments += 1;
            }
        } else if (/^runs\/\d+\.jsonl$/.test(path) && ! logStarted) {
            finish();
            runsStarted = true;
            const lines = decode(path, bytes).split('\n').filter((line) => line !== '');
            const records = lines.map((line, index) => parse(`${path}:${index + 1}`, line, runSchema));

            await tx.exports.putRuns(records);
            counts.runs += records.length;
        } else if (/^log\/\d+\.jsonl$/.test(path)) {
            finish();
            logStarted = true;
            const lines = decode(path, bytes).split('\n').filter((line) => line !== '');
            const records = lines.map((line, index) => parse(`${path}:${index + 1}`, line, logSchema));

            for (const record of records) {
                if (! tickets.has(record.ticket)) {
                    throw new ArchiveError(`${path} has a log record of ${record.ticket}, which the export doesn't have`);
                }

                if (record.board !== boardOf.get(record.ticket) || (record.activity !== null && record.activity.ticket !== record.ticket)) {
                    throw new ArchiveError(`${path} has a log record of ${record.ticket} with another ticket's board or activity`);
                }
            }

            await tx.exports.putLog(records as unknown as StoredLog[]);
            counts.log += records.length;
        } else {
            throw new ArchiveError(`The export has a file it shouldn't, or out of order: ${path}`);
        }
    }

    if (manifest === undefined) {
        throw new ArchiveError('The export has no manifest: it was cut off');
    }

    if (manifest.version > ARCHIVE_VERSION) {
        throw new ArchiveError(`The export is version ${manifest.version} of the format, and this server reads up to ${ARCHIVE_VERSION}: upgrade it`);
    }

    const differs = manifest.files.length !== files.length
        || manifest.files.some((listed, index) => listed.path !== files[index]!.path || listed.bytes !== files[index]!.bytes || listed.sha256 !== files[index]!.sha256);

    if (differs || JSON.stringify(manifest.counts) !== JSON.stringify(counts)) {
        throw new ArchiveError('The export doesn\'t match its manifest: it was changed or damaged');
    }

    return { exportedAt: manifest.exportedAt, exportedBy: manifest.exportedBy, ...counts };
}

/** A ticket as it is restored: without the run that held it, which is gone. */
function withoutRun(ticket: Ticket): Ticket {
    return ticket.hold === null ? ticket : { ...ticket, hold: null, pendingMove: null, takenAt: null };
}

function decode(path: string, bytes: Uint8Array): string {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        throw new ArchiveError(`${path} isn't UTF-8`);
    }
}

function parse<T extends z.ZodType>(path: string, input: Uint8Array | string, schema: T): z.infer<T> {
    let value: unknown;

    try {
        value = JSON.parse(typeof input === 'string' ? input : decode(path, input));
    } catch (error) {
        throw error instanceof ArchiveError ? error : new ArchiveError(`${path} isn't JSON`);
    }

    const result = schema.safeParse(value);

    if (! result.success) {
        throw new ArchiveError(`${path} is invalid: ${z.prettifyError(result.error)}`);
    }

    return result.data;
}

/**
 * A stream that a writer fills, which waits while the reader is behind, so a large export never sits in memory.
 * If the reader goes away, the next write throws, which ends the writer.
 */
export function pushStream(produce: (write: (chunk: Uint8Array) => Promise<void>) => Promise<void>): ReadableStream<Uint8Array> {
    let wake: (() => void) | undefined;
    let cancelled = false;

    return new ReadableStream<Uint8Array>({
        start(controller) {
            const write = async (chunk: Uint8Array) => {
                if (cancelled) {
                    throw new Error('The export was cancelled');
                }

                controller.enqueue(chunk);

                while (! cancelled && (controller.desiredSize ?? 1) <= 0) {
                    await new Promise<void>((resolve) => {
                        wake = resolve;
                    });
                }
            };

            produce(write).then(() => controller.close(), (error: unknown) => {
                if (! cancelled) {
                    console.error(error);
                    controller.error(error);
                }
            });
        },
        pull() {
            wake?.();
            wake = undefined;
        },
        cancel() {
            cancelled = true;
            wake?.();
            wake = undefined;
        },
    }, new ByteLengthQueuingStrategy({ highWaterMark: 4 * 1024 * 1024 }));
}
