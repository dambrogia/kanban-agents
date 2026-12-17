import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, asc, desc, eq, getTableColumns, gt, gte, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import {
    ConflictError, InvalidError, NotFoundError,
    type Activity, type ActivityOptions, type AttachmentInfo, type ConfigStore, type ConfigVersion, type ExportStore, type LeaseStore, type LogEntry,
    type LogRecord, type Run, type RunEnd, type RunFilter, type RunModelUsage, type RunRecord, type RunStart, type RunStore, type Notification, type OutboxEntry, type OutboxStore, type SearchHit, type SearchOptions, type SearchQuery,
    type SearchResult, type Storage, type StoredLog, type StoredToken, type Ticket, type TicketFilter, type TicketMeta, type TokenRecord, type TokenStore, type Tx,
} from '@kanban-agents/core';
import { assertNoNul, chunks, isText, likePrefix, logColumns, RUN_LIMIT, RUN_LIMIT_MAX, runEndColumns, runModelRows, searchWords, tagText } from '../common.js';
import { snippet } from '../snippet.js';
import * as schema from './schema.js';

const { tickets, ticketTags, blockers, ticketLog, attachments, boardCounters, tokens, configVersions, outbox, leases, runs, runModels } = schema;
const { content: _content, search: _search, ...metaColumns } = getTableColumns(tickets);

const MIGRATIONS = fileURLToPath(new URL('../../migrations/postgres', import.meta.url));
/** The advisory lock every writing transaction takes first, so writers run one at a time across every process. */
const WRITE_LOCK = 0x6b616e62;
/** The advisory lock that migrations run under, so processes that start at once apply each one once. */
const MIGRATE_LOCK = 0x6b616e63;
/** How long a transaction waits for another process to finish its write, as on sqlite. */
const LOCK_TIMEOUT = '15s';
/**
 * A ticket's words are searched up to this many characters: the title, then the markdown and tag values, then
 * text attachments. postgres can't keep a search vector over 1 MB, and each word takes several bytes in it.
 */
const MAX_SEARCH_CHARS = 300_000;
/** postgres's codes for text it can't store, such as a NUL character. */
const UNSTORABLE_TEXT = new Set(['22021', '22P05']);

type Db = Parameters<Parameters<PostgresJsDatabase<typeof schema>['transaction']>[0]>[0];

/**
 * Tickets in a postgres database. A writing transaction first takes one advisory lock, which it holds until its
 * commit, so writers run one at a time as on sqlite, across every process. A read-only one runs at REPEATABLE READ,
 * so it sees one state throughout, without keeping writers out. Migrations run on the first transaction, and
 * again on the next one if they failed, such as while the database couldn't be reached.
 */
export class PostgresStorage implements Storage {
    private readonly client: postgres.Sql;
    private readonly db: PostgresJsDatabase<typeof schema>;
    private ready: Promise<void> | undefined;
    /** Set inside a transaction's work, to catch one that starts another, which could wait on itself forever. */
    private readonly inside = new AsyncLocalStorage<true>();

    constructor(url: string) {
        this.client = postgres(url, { max: 10, onnotice: () => {} });
        this.db = drizzle(this.client, { schema });
    }

    /** Applies the migrations once. A failure is reported to this transaction, and the next one tries again. */
    private open(): Promise<void> {
        this.ready ??= migrate(this.client).catch((error: unknown) => {
            this.ready = undefined;
            throw error;
        });

        return this.ready;
    }

    async transaction<T>(work: (tx: Tx) => Promise<T>, { readonly = false }: { readonly?: boolean } = {}): Promise<T> {
        if (this.inside.getStore()) {
            throw new Error('A transaction cannot start another one. Use the tx it was given');
        }

        await this.open();

        try {
            return await this.db.transaction(async (tx) => {
                if (! readonly) {
                    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`));
                    await tx.execute(sql`SELECT pg_advisory_xact_lock(${WRITE_LOCK})`);
                }

                return this.inside.run(true, () => work(new PostgresTx(tx)));
            }, readonly ? { isolationLevel: 'repeatable read', accessMode: 'read only' } : { isolationLevel: 'read committed' });
        } catch (error) {
            // such as a NUL in a ticket ID that is only looked up: the caller's mistake, as on sqlite
            const code = (error as { code?: unknown; cause?: { code?: unknown } }).code ?? (error as { cause?: { code?: unknown } }).cause?.code;

            if (typeof code === 'string' && UNSTORABLE_TEXT.has(code)) {
                throw new InvalidError('The request contains text that can\'t be stored, such as a NUL character');
            }

            throw error;
        }
    }

    /** A read-only transaction on a connection of its own from the pool, so it holds up no other. */
    async longRead<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
        return this.transaction(work, { readonly: true });
    }

    async close(): Promise<void> {
        await this.ready?.catch(() => {});
        await this.client.end();
    }
}

/**
 * Applies the migrations that drizzle-kit wrote, in order, each once: kanban_migrations records the applied ones.
 * In one transaction, under an advisory lock, so processes that start at once don't apply one twice.
 */
async function migrate(client: postgres.Sql): Promise<void> {
    const journal: { entries: { idx: number; tag: string }[] } = JSON.parse(fs.readFileSync(join(MIGRATIONS, 'meta/_journal.json'), 'utf8'));

    await client.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(${MIGRATE_LOCK})`;
        await tx`CREATE TABLE IF NOT EXISTS kanban_migrations (idx integer PRIMARY KEY, tag text NOT NULL, applied_at text NOT NULL)`;
        const applied = new Set((await tx<{ idx: number }[]>`SELECT idx FROM kanban_migrations`).map((row) => row.idx));

        for (const entry of journal.entries.filter((found) => ! applied.has(found.idx)).sort((a, b) => a.idx - b.idx)) {
            const statements = fs.readFileSync(join(MIGRATIONS, `${entry.tag}.sql`), 'utf8').split('--> statement-breakpoint');

            for (const statement of statements.filter((found) => found.trim() !== '')) {
                await tx.unsafe(statement);
            }

            await tx`INSERT INTO kanban_migrations (idx, tag, applied_at) VALUES (${entry.idx}, ${entry.tag}, ${new Date().toISOString()})`;
        }
    });
}

type MetaRow = Omit<typeof tickets.$inferSelect, 'content' | 'search'>;

class PostgresTx implements Tx {
    readonly tokens: TokenStore;
    readonly configs: ConfigStore;
    readonly outbox: OutboxStore;
    readonly leases: LeaseStore;
    readonly runs: RunStore;
    readonly exports: ExportStore;

    constructor(private readonly db: Db) {
        this.exports = new PostgresExports(db);
        this.tokens = new PostgresTokens(db);
        this.configs = new PostgresConfigs(db);
        this.outbox = new PostgresOutbox(db);
        this.leases = new PostgresLeases(db);
        this.runs = new PostgresRuns(db);
    }

    async ticket(id: string): Promise<Ticket | undefined> {
        const [row] = await this.db.select({ ...metaColumns, content: tickets.content }).from(tickets).where(eq(tickets.id, id));

        if (row === undefined) {
            return undefined;
        }

        const { content, ...meta } = row;
        return { ...(await this.complete([meta]))[0]!, content };
    }

    async tickets({ boards, ids, archived }: TicketFilter): Promise<TicketMeta[]> {
        const where: SQL[] = [];

        if (boards !== undefined) {
            where.push(boards.length === 0 ? sql`false` : inArray(tickets.board, boards));
        }

        if (archived !== undefined) {
            where.push(archived ? isNotNull(tickets.archivedAt) : isNull(tickets.archivedAt));
        }

        const select = () => this.db.select(metaColumns).from(tickets);
        const rows: MetaRow[] = [];

        if (ids === undefined) {
            rows.push(...await select().where(and(...where)));
        } else {
            for (const part of chunks(ids)) {
                rows.push(...await select().where(and(inArray(tickets.id, part), ...where)));
            }
        }

        return this.complete(rows);
    }

    /** Adds the tags and blockers. */
    private async complete(rows: MetaRow[]): Promise<TicketMeta[]> {
        const tags = new Map<string, Record<string, string>>();
        const blockedBy = new Map<string, Ticket['blockedBy']>();

        for (const part of chunks(rows.map((row) => row.id))) {
            for (const tag of await this.db.select().from(ticketTags).where(inArray(ticketTags.ticket, part)).orderBy(asc(ticketTags.name))) {
                tags.set(tag.ticket, { ...tags.get(tag.ticket), [tag.name]: tag.value });
            }

            for (const blocker of await this.db.select().from(blockers).where(inArray(blockers.ticket, part)).orderBy(asc(blockers.position))) {
                const list = blockedBy.get(blocker.ticket) ?? [];
                list.push({
                    ...(blocker.blockingTicket === null ? {} : { ticket: blocker.blockingTicket }),
                    ...(blocker.reason === null ? {} : { reason: blocker.reason }),
                    at: blocker.at,
                });
                blockedBy.set(blocker.ticket, list);
            }
        }

        return rows.map((row) => ({
            ...row,
            hold: row.hold ?? null,
            pendingMove: row.pendingMove ?? null,
            tags: tags.get(row.id) ?? {},
            blockedBy: blockedBy.get(row.id) ?? [],
        }));
    }

    async nextNumber(prefix: string): Promise<number> {
        const [row] = await this.db.insert(boardCounters).values({ prefix, last: 1 })
            .onConflictDoUpdate({ target: boardCounters.prefix, set: { last: sql`${boardCounters.last} + 1` } })
            .returning({ last: boardCounters.last });

        return row!.last;
    }

    async insert(ticket: Ticket, log: LogRecord[]): Promise<void> {
        assertNoNul([ticket, log], 'ticket');
        const { tags: _tags, blockedBy: _blockedBy, ...row } = ticket;

        await this.db.insert(tickets).values(row);
        await this.writeRelated(ticket);
        await this.writeLog(ticket, log);
        await this.index(ticket);
    }

    async update(ticket: Ticket, expectedVersion: number, log: LogRecord[]): Promise<Ticket> {
        assertNoNul([ticket, log], 'ticket');
        const { tags: _tags, blockedBy: _blockedBy, id, ...row } = ticket;
        const stored = { ...ticket, version: expectedVersion + 1 };
        const [before] = await this.db.select({ title: tickets.title, content: tickets.content }).from(tickets).where(eq(tickets.id, id));
        // sorted by name, as tagText sorts them
        const tagsBefore = await this.db.select({ value: ticketTags.value }).from(ticketTags).where(eq(ticketTags.ticket, id)).orderBy(asc(ticketTags.name));
        const updated = await this.db.update(tickets)
            .set({ ...row, version: stored.version })
            .where(and(eq(tickets.id, id), eq(tickets.version, expectedVersion)))
            .returning({ id: tickets.id });

        if (updated.length === 0) {
            const [current] = await this.db.select({ version: tickets.version }).from(tickets).where(eq(tickets.id, id));

            throw current === undefined
                ? new NotFoundError(`Ticket ${id} does not exist`)
                : new ConflictError(`${id} changed since it was read: it is at version ${current.version}, not ${expectedVersion}`);
        }

        await this.db.delete(ticketTags).where(eq(ticketTags.ticket, id));
        await this.db.delete(blockers).where(eq(blockers.ticket, id));
        await this.writeRelated(stored);
        await this.writeLog(stored, log);

        // most writes are moves, takes and comments, which change nothing that is searched
        if (before?.title !== stored.title || before.content !== stored.content || tagText(stored.tags) !== tagsBefore.map((tag) => tag.value).join(' ')) {
            await this.index(stored);
        }

        return stored;
    }

    private async writeRelated(ticket: Ticket): Promise<void> {
        const tags = Object.entries(ticket.tags).map(([name, value]) => ({ ticket: ticket.id, name, value }));
        const blocked = ticket.blockedBy.map((blocker, position) => ({
            ticket: ticket.id,
            position,
            blockingTicket: blocker.ticket ?? null,
            reason: blocker.reason ?? null,
            at: blocker.at,
        }));

        if (tags.length > 0) {
            await this.db.insert(ticketTags).values(tags);
        }

        if (blocked.length > 0) {
            await this.db.insert(blockers).values(blocked);
        }
    }

    private async writeLog(ticket: Ticket, log: LogRecord[]): Promise<void> {
        if (log.length > 0) {
            await this.db.insert(ticketLog).values(log.map(({ entry, activity }) => ({
                ticket: ticket.id,
                board: ticket.board,
                at: entry.at,
                type: entry.type,
                entry,
                activity: activity ?? null,
                ...logColumns(entry),
            })));
        }
    }

    /**
     * Rewrites the ticket's search vector: title (A), content and tag values (B), text attachments (C). Only their
     * words go in, letters and digits as sqlite's tokenizer takes them, lowercased and without accents, so both
     * stores find the same tickets. Up to MAX_SEARCH_CHARS of words in all, in that order.
     */
    private async index(ticket: Pick<Ticket, 'id' | 'title' | 'content' | 'tags'>): Promise<void> {
        let budget = MAX_SEARCH_CHARS;
        const vector = (text: string, weight: string) => {
            const words = searchWords(text).slice(0, Math.max(budget, 0));
            budget -= words.length;
            return sql`setweight(to_tsvector('simple', ${words}), ${sql.raw(`'${weight}'`)})`;
        };
        const title = vector(ticket.title, 'A');
        const body = vector(`${ticket.content}\n${tagText(ticket.tags)}`, 'B');
        const attached = vector((await this.attachmentTexts(ticket.id)).join('\n\n'), 'C');

        await this.db.update(tickets).set({ search: sql`${title} || ${body} || ${attached}` }).where(eq(tickets.id, ticket.id));
    }

    private async attachmentTexts(ticket: string): Promise<string[]> {
        const rows = await this.db.select({ bytes: attachments.bytes }).from(attachments)
            .where(and(eq(attachments.ticket, ticket), eq(attachments.isText, true)))
            .orderBy(asc(attachments.name));

        return rows.map(({ bytes }) => Buffer.from(bytes).toString('utf8'));
    }

    private async reindex(id: string): Promise<void> {
        const ticket = await this.ticket(id);

        if (ticket !== undefined) {
            await this.index(ticket);
        }
    }

    async log(ticket: string): Promise<LogEntry[]> {
        const rows = await this.db.select({ entry: ticketLog.entry }).from(ticketLog).where(eq(ticketLog.ticket, ticket)).orderBy(asc(ticketLog.seq));
        return rows.map(({ entry }) => entry);
    }

    async activity(board: string, { since, last }: ActivityOptions): Promise<Activity[]> {
        const where = [eq(ticketLog.board, board), isNotNull(ticketLog.activity)];

        if (since !== undefined) {
            where.push(gte(ticketLog.at, since.toISOString()));
        }

        const query = this.db.select({ activity: ticketLog.activity }).from(ticketLog).where(and(...where)).orderBy(desc(ticketLog.seq));
        const rows = last === undefined ? await query : await query.limit(last);

        return rows.map(({ activity }) => activity!).reverse();
    }

    async search(query: SearchQuery, { boards, archived, limit }: SearchOptions): Promise<SearchResult> {
        const phrase = (text: string) => sql`phraseto_tsquery('simple', ${searchWords(text)})`;
        const include = query.terms.filter((term) => ! term.exclude).map((term) => phrase(term.text));
        const exclude = query.terms.filter((term) => term.exclude).map((term) => sql`!!${phrase(term.text)}`);
        const match = sql.join([...include, ...exclude], sql` && `);

        const where = [sql`t.search @@ (${match})`];

        if (boards !== undefined) {
            where.push(boards.length === 0 ? sql`false` : sql`t.board IN (${sql.join(boards.map((board) => sql`${board}`), sql`, `)})`);
        }

        if (archived === false) {
            where.push(sql`t.archived_at IS NULL`);
        }

        const condition = sql.join(where, sql` AND `);
        const [{ total }] = await this.db.execute<{ total: number }>(sql`SELECT count(*)::int AS total FROM tickets t WHERE ${condition}`) as unknown as [{ total: number }];
        // the weights of D, C, B and A, as sqlite has them
        const rows = await this.db.execute<{ id: string; board: string; title: string; status: string; archived_at: string | null; content: string }>(sql`
            SELECT t.id, t.board, t.title, t.status, t.archived_at, t.content
            FROM tickets t
            WHERE ${condition}
            ORDER BY ts_rank('{0.2, 0.2, 0.4, 1.0}', t.search, (${match})) DESC, t.id
            LIMIT ${limit}
        `);

        const hits: SearchHit[] = [];

        for (const { archived_at: archivedAt, content, ...row } of rows) {
            const tags = await this.db.select({ value: ticketTags.value }).from(ticketTags).where(eq(ticketTags.ticket, row.id)).orderBy(asc(ticketTags.name));
            const fields = [row.title, content, tags.map((tag) => tag.value).join(' ')];
            // the same snippet as on sqlite. Attachments are only read when nothing else matched
            const shown = snippet(fields, query.terms);
            const matched = shown.includes('[') ? shown : snippet([...await this.attachmentTexts(row.id), ...fields], query.terms);

            hits.push({ id: row.id, board: row.board, title: row.title, status: row.status, archived: archivedAt !== null, snippet: matched });
        }

        return { total, hits };
    }

    async attachments(ticket: string): Promise<AttachmentInfo[]> {
        return this.db.select(infoColumns).from(attachments).where(eq(attachments.ticket, ticket)).orderBy(asc(attachments.name));
    }

    async attachment(ticket: string, name: string): Promise<{ info: AttachmentInfo; bytes: Uint8Array } | undefined> {
        const [row] = await this.db.select({ ...infoColumns, data: attachments.bytes }).from(attachments)
            .where(and(eq(attachments.ticket, ticket), eq(attachments.name, name)));

        if (row === undefined) {
            return undefined;
        }

        const { data, ...info } = row;
        return { info, bytes: new Uint8Array(data) };
    }

    async putAttachment(ticket: string, name: string, bytes: Uint8Array, at: string): Promise<AttachmentInfo> {
        assertNoNul(name, 'attachment name');
        const info: AttachmentInfo = {
            name,
            bytes: bytes.byteLength,
            sha256: createHash('sha256').update(bytes).digest('hex'),
            isText: isText(bytes),
            updatedAt: at,
        };
        const values = { size: info.bytes, sha256: info.sha256, isText: info.isText, updatedAt: at, bytes: Buffer.from(bytes) };

        await this.db.insert(attachments).values({ ticket, name, ...values })
            .onConflictDoUpdate({ target: [attachments.ticket, attachments.name], set: values });
        await this.reindex(ticket);

        return info;
    }

    async deleteAttachment(ticket: string, name: string): Promise<boolean> {
        const deleted = await this.db.delete(attachments)
            .where(and(eq(attachments.ticket, ticket), eq(attachments.name, name)))
            .returning({ name: attachments.name });

        if (deleted.length > 0) {
            await this.reindex(ticket);
        }

        return deleted.length > 0;
    }
}

const infoColumns = {
    name: attachments.name,
    bytes: attachments.size,
    sha256: attachments.sha256,
    isText: attachments.isText,
    updatedAt: attachments.updatedAt,
};

const { secretHash: _secretHash, ...tokenColumns } = getTableColumns(tokens);
const toToken = (row: Omit<typeof tokens.$inferSelect, 'secretHash'>): TokenRecord => ({ ...row, scope: row.scope ?? null, boards: row.boards ?? null });

class PostgresTokens implements TokenStore {
    constructor(private readonly db: Db) {}

    async insert(token: TokenRecord, secretHash: string): Promise<void> {
        await this.db.insert(tokens).values({ ...token, secretHash });
    }

    async bySecret(secretHash: string): Promise<TokenRecord | undefined> {
        const [row] = await this.db.select(tokenColumns).from(tokens).where(eq(tokens.secretHash, secretHash));
        return row && toToken(row);
    }

    async byId(id: string): Promise<TokenRecord | undefined> {
        const [row] = await this.db.select(tokenColumns).from(tokens).where(eq(tokens.id, id));
        return row && toToken(row);
    }

    async prune(before: string): Promise<number> {
        const deleted = await this.db.delete(tokens)
            .where(and(eq(tokens.role, 'agent'), sql`coalesce(${tokens.revokedAt}, ${tokens.expiresAt}) < ${before}`))
            .returning({ id: tokens.id });

        return deleted.length;
    }

    async list(): Promise<TokenRecord[]> {
        return (await this.db.select(tokenColumns).from(tokens).orderBy(desc(tokens.createdAt), asc(tokens.id))).map(toToken);
    }

    async revoke(id: string, at: string): Promise<boolean> {
        const revoked = await this.db.update(tokens).set({ revokedAt: at }).where(and(eq(tokens.id, id), isNull(tokens.revokedAt))).returning({ id: tokens.id });
        return revoked.length > 0;
    }

    async seen(id: string, at: string): Promise<void> {
        await this.db.update(tokens).set({ lastSeenAt: at }).where(eq(tokens.id, id));
    }

    async revokeForTicket(ticket: string, at: string): Promise<number> {
        const revoked = await this.db.update(tokens).set({ revokedAt: at })
            .where(and(eq(tokens.role, 'agent'), isNull(tokens.revokedAt), sql`${tokens.scope}->>'ticket' = ${ticket}`))
            .returning({ id: tokens.id });

        return revoked.length;
    }
}

class PostgresConfigs implements ConfigStore {
    constructor(private readonly db: Db) {}

    async current(): Promise<ConfigVersion | undefined> {
        const [row] = await this.db.select().from(configVersions).orderBy(desc(configVersions.version)).limit(1);
        return row;
    }

    async add(config: unknown, appliedBy: string, appliedAt: string): Promise<ConfigVersion> {
        assertNoNul(config, 'config');
        const version = ((await this.current())?.version ?? 0) + 1;
        const row = { version, config, appliedBy, appliedAt };
        await this.db.insert(configVersions).values(row);
        return row;
    }
}

class PostgresExports implements ExportStore {
    constructor(private readonly db: Db) {}

    async empty(): Promise<boolean> {
        const [ticket] = await this.db.select({ id: tickets.id }).from(tickets).limit(1);
        const [counter] = await this.db.select({ prefix: boardCounters.prefix }).from(boardCounters).limit(1);
        const [config] = await this.db.select({ version: configVersions.version }).from(configVersions).limit(1);
        return ticket === undefined && counter === undefined && config === undefined;
    }

    async configs(): Promise<ConfigVersion[]> {
        return this.db.select().from(configVersions).orderBy(asc(configVersions.version));
    }

    async putConfig(config: ConfigVersion): Promise<void> {
        assertNoNul(config, 'config');
        await this.db.insert(configVersions).values(config);
    }

    async counters(): Promise<Record<string, number>> {
        return Object.fromEntries((await this.db.select().from(boardCounters).orderBy(asc(boardCounters.prefix))).map((row) => [row.prefix, row.last]));
    }

    async putCounter(prefix: string, last: number): Promise<void> {
        await this.db.insert(boardCounters).values({ prefix, last });
    }

    async tokens(): Promise<StoredToken[]> {
        return (await this.db.select().from(tokens).orderBy(asc(tokens.createdAt), asc(tokens.id)))
            .map(({ secretHash, ...row }) => ({ ...toToken(row), secretHash }));
    }

    async ticketIds(): Promise<string[]> {
        return (await this.db.select({ id: tickets.id }).from(tickets).orderBy(asc(tickets.id))).map((row) => row.id);
    }

    async log(after: number, limit: number): Promise<(StoredLog & { seq: number })[]> {
        return (await this.db.select().from(ticketLog).where(gt(ticketLog.seq, after)).orderBy(asc(ticketLog.seq)).limit(limit))
            .map(({ seq, ticket, board, entry, activity }) => ({ seq, ticket, board, entry, activity: activity ?? null }));
    }

    async runs(after: { startedAt: string; id: string } | undefined, limit: number): Promise<Run[]> {
        const rows = await this.db.select().from(runs)
            .where(after === undefined ? undefined : afterRun(after))
            .orderBy(asc(runs.startedAt), asc(runs.id))
            .limit(limit);

        return withModels(this.db, rows);
    }

    async putRuns(list: Run[]): Promise<void> {
        assertNoNul(list, 'run');

        for (const { models, ...row } of list) {
            await this.db.insert(runs).values(row);
            const rows = runModelRows(row.id, models);

            if (rows.length > 0) {
                await this.db.insert(runModels).values(rows);
            }
        }
    }

    async putLog(log: StoredLog[]): Promise<void> {
        assertNoNul(log, 'log');

        for (const part of chunks(log)) {
            await this.db.insert(ticketLog).values(part.map(({ ticket, board, entry, activity }) => ({ ticket, board, at: entry.at, type: entry.type, entry, activity, ...logColumns(entry) })));
        }
    }
}

function afterRun(after: { startedAt: string; id: string }): SQL {
    return sql`(${runs.startedAt} > ${after.startedAt} OR (${runs.startedAt} = ${after.startedAt} AND ${runs.id} > ${after.id}))`;
}

async function withModels(db: Db, rows: RunRecord[]): Promise<Run[]> {
    const models = new Map<string, RunModelUsage[]>();

    for (const part of chunks(rows.map((row) => row.id))) {
        for (const row of await db.select().from(runModels).where(inArray(runModels.runId, part)).orderBy(asc(runModels.runId), asc(runModels.model))) {
            models.set(row.runId, [...models.get(row.runId) ?? [], {
                model: row.model, input: row.inputTokens, output: row.outputTokens, cacheRead: row.cacheReadTokens, cacheWrite: row.cacheWriteTokens, costUsd: row.costUsd,
            }]);
        }
    }

    return rows.map((row) => ({ ...row, models: models.get(row.id) ?? [] }));
}

class PostgresRuns implements RunStore {
    constructor(private readonly db: Db) {}

    async start(run: RunStart): Promise<void> {
        assertNoNul(run, 'run');
        await this.db.insert(runs).values(run);
    }

    async end(id: string, end: RunEnd): Promise<boolean> {
        assertNoNul(end, 'run');
        const done = await this.db.update(runs).set(runEndColumns(end)).where(and(eq(runs.id, id), isNull(runs.endedAt))).returning({ id: runs.id });
        const rows = runModelRows(id, end.usage?.models);

        if (done.length > 0 && rows.length > 0) {
            await this.db.insert(runModels).values(rows);
        }

        return done.length > 0;
    }

    async get(id: string): Promise<Run | undefined> {
        const [row] = await this.db.select().from(runs).where(eq(runs.id, id));
        return row === undefined ? undefined : (await withModels(this.db, [row]))[0];
    }

    async list({ board, ticket, status, outcome, since, until, open, after, limit }: RunFilter): Promise<RunRecord[]> {
        // and() leaves out what is undefined
        const where = [
            board === undefined ? undefined : eq(runs.board, board),
            ticket === undefined ? undefined : eq(runs.ticket, ticket),
            status === undefined ? undefined : eq(runs.startStatus, status),
            outcome === undefined ? undefined : eq(runs.outcome, outcome),
            since === undefined ? undefined : gte(runs.startedAt, since),
            until === undefined ? undefined : sql`${runs.startedAt} < ${until}`,
            open ? isNull(runs.endedAt) : undefined,
            after === undefined ? undefined : afterRun(after),
        ];

        return this.db.select().from(runs).where(and(...where)).orderBy(asc(runs.startedAt), asc(runs.id)).limit(Math.min(limit ?? RUN_LIMIT, RUN_LIMIT_MAX));
    }
}

class PostgresOutbox implements OutboxStore {
    constructor(private readonly db: Db) {}

    async add(notification: Notification, at: string, { once = false }: { once?: boolean } = {}): Promise<boolean> {
        assertNoNul(notification, 'notification');
        const hourBefore = new Date(Date.parse(at) - 3_600_000).toISOString();
        const [recent] = await this.db.select({ id: outbox.id }).from(outbox)
            .where(once ? eq(outbox.key, notification.key) : and(eq(outbox.key, notification.key), gte(outbox.createdAt, hourBefore)))
            .limit(1);

        if (recent !== undefined) {
            return false;
        }

        await this.db.insert(outbox).values({
            key: notification.key,
            level: notification.level,
            message: notification.message,
            ticket: notification.ticket ?? null,
            createdAt: at,
            delivered: [],
            failed: [],
            once,
            attempts: 0,
            nextAttemptAt: at,
            lastError: null,
            doneAt: null,
        });

        return true;
    }

    async claim(at: string, limit: number, leaseUntil: string): Promise<OutboxEntry[]> {
        const due = await this.db.select().from(outbox)
            .where(and(isNull(outbox.doneAt), sql`${outbox.nextAttemptAt} <= ${at}`))
            .orderBy(asc(outbox.id))
            .limit(limit);

        if (due.length > 0) {
            await this.db.update(outbox).set({ nextAttemptAt: leaseUntil }).where(inArray(outbox.id, due.map((row) => row.id)));
        }

        return due.map(toEntry);
    }

    async attempted(id: number, { delivered, failed, error, nextAttemptAt, done }: { delivered: string[]; failed: string[]; error: string | null; nextAttemptAt: string; done: boolean }, at: string): Promise<void> {
        await this.db.update(outbox)
            .set({ delivered, failed, lastError: error, nextAttemptAt, attempts: sql`${outbox.attempts} + 1`, doneAt: done ? at : null })
            .where(eq(outbox.id, id));
    }

    async count(prefix: string, since: string): Promise<number> {
        const [row] = await this.db.select({ count: sql<number>`count(*)::int` }).from(outbox)
            .where(and(sql`${outbox.key} LIKE ${likePrefix(prefix)} ESCAPE '\\'`, gte(outbox.createdAt, since)));

        return row!.count;
    }

    async list(limit: number): Promise<OutboxEntry[]> {
        return (await this.db.select().from(outbox).orderBy(desc(outbox.id)).limit(limit)).map(toEntry);
    }

    async prune(before: string, onceBefore: string): Promise<number> {
        const deleted = await this.db.delete(outbox).where(and(
            isNotNull(outbox.doneAt),
            sql`${outbox.doneAt} < CASE WHEN ${outbox.once} THEN ${onceBefore} ELSE ${before} END`,
        )).returning({ id: outbox.id });

        return deleted.length;
    }
}

class PostgresLeases implements LeaseStore {
    constructor(private readonly db: Db) {}

    async take(name: string, holder: string, at: string, until: string): Promise<boolean> {
        const taken = await this.db.insert(leases).values({ name, holder, until })
            .onConflictDoUpdate({
                target: leases.name,
                set: { holder, until },
                setWhere: sql`${leases.holder} = ${holder} OR ${leases.until} <= ${at}`,
            })
            .returning({ name: leases.name });

        return taken.length > 0;
    }

    async release(name: string, holder: string): Promise<void> {
        await this.db.delete(leases).where(and(eq(leases.name, name), eq(leases.holder, holder)));
    }
}

function toEntry(row: typeof outbox.$inferSelect): OutboxEntry {
    const { ticket, ...rest } = row;
    return { ...rest, ...(ticket === null ? {} : { ticket }) };
}
