import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { and, asc, desc, eq, getTableColumns, gt, gte, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import {
    ConflictError, NotFoundError,
    type Activity, type ActivityOptions, type AttachmentInfo, type LogEntry, type LogRecord, type Run, type RunEnd, type RunFilter, type RunModelUsage, type RunRecord, type RunStart, type RunStore, type SearchHit,
    type ConfigStore, type ConfigVersion, type ExportStore, type LeaseStore, type StoredLog, type StoredToken, type Notification, type OutboxEntry, type OutboxStore, type SearchOptions, type SearchQuery, type SearchResult, type Storage, type Ticket, type TicketFilter,
    type TicketMeta, type TokenRecord, type TokenStore, type Tx,
} from '@kanban-agents/core';
import { assertNoNul, chunks, isText, likePrefix, logColumns, RUN_LIMIT, RUN_LIMIT_MAX, runEndColumns, runModelRows, tagText } from '../common.js';
import { snippet } from '../snippet.js';
import * as schema from './schema.js';

const { tickets, ticketTags, blockers, ticketLog, attachments, boardCounters, searchRows, tokens, configVersions, outbox, leases, runs, runModels } = schema;
const { content: _content, ...metaColumns } = getTableColumns(tickets);

const MIGRATIONS = fileURLToPath(new URL('../../migrations/sqlite', import.meta.url));
/** How long a transaction waits for another process to finish its write. */
const BUSY_TIMEOUT_MS = 15_000;

type Db = BetterSQLite3Database<typeof schema>;

/**
 * Tickets in one sqlite file. A writing transaction starts with BEGIN IMMEDIATE, so it holds the one write lock
 * from its first read to its commit. Other processes wait for it, up to BUSY_TIMEOUT_MS. A read-only one starts
 * with BEGIN, and sees the state as of its first read without keeping writers out.
 */
export class SqliteStorage implements Storage {
    private readonly sqlite: Database.Database;
    private readonly db: Db;
    private readonly file: string;
    /** Transactions of this process, one after the other: they share one connection. */
    private queue: Promise<unknown> = Promise.resolve();
    /** Set inside a transaction's work, to catch one that starts another, which would wait on itself forever. */
    private readonly inside = new AsyncLocalStorage<true>();

    constructor(file: string) {
        if (file !== ':memory:') {
            fs.mkdirSync(dirname(file), { recursive: true });
        }

        this.file = file;
        this.sqlite = new Database(file, { timeout: BUSY_TIMEOUT_MS });
        this.sqlite.pragma('journal_mode = WAL');
        this.sqlite.pragma('synchronous = NORMAL');
        this.sqlite.pragma('foreign_keys = ON');
        this.db = drizzle(this.sqlite, { schema });
        migrate(this.sqlite);
    }

    async transaction<T>(work: (tx: Tx) => Promise<T>, { readonly = false }: { readonly?: boolean } = {}): Promise<T> {
        if (this.inside.getStore()) {
            throw new Error('A transaction cannot start another one. Use the tx it was given');
        }

        const run = this.queue.then(async () => {
            this.sqlite.exec(readonly ? 'BEGIN' : 'BEGIN IMMEDIATE');

            try {
                const result = await this.inside.run(true, () => work(new SqliteTx(this.db)));
                this.sqlite.exec('COMMIT');
                return result;
            } catch (error) {
                // sqlite may have rolled back already, e.g. when the disk is full. Then a second rollback would hide the error
                if (this.sqlite.inTransaction) {
                    this.sqlite.exec('ROLLBACK');
                }

                throw error;
            }
        });
        // the next one waits for this one, whether it fails or not
        this.queue = run.catch(() => {});

        return run;
    }

    /**
     * On its own read-only connection, which WAL lets read one state while the main one goes on writing. An
     * in-memory database has no second connection, so there it waits its turn as any read-only transaction.
     */
    async longRead<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
        if (this.file === ':memory:' || this.file === '') {
            return this.transaction(work, { readonly: true });
        }

        const sqlite = new Database(this.file, { readonly: true, fileMustExist: true, timeout: BUSY_TIMEOUT_MS });

        try {
            sqlite.exec('BEGIN');
            // the snapshot starts at the first read, not at BEGIN
            sqlite.prepare('SELECT count(*) FROM tickets').get();
            const result = await work(new SqliteTx(drizzle(sqlite, { schema })));
            sqlite.exec('COMMIT');
            return result;
        } finally {
            sqlite.close();
        }
    }

    async close(): Promise<void> {
        await this.queue;
        this.sqlite.close();
    }
}

/**
 * Applies the migrations that drizzle-kit wrote, in order. PRAGMA user_version counts the applied ones.
 * Under BEGIN IMMEDIATE, so processes that open a new file at the same time apply each one once.
 */
function migrate(sqlite: Database.Database): void {
    const journal: { entries: { idx: number; tag: string }[] } = JSON.parse(fs.readFileSync(join(MIGRATIONS, 'meta/_journal.json'), 'utf8'));

    sqlite.exec('BEGIN IMMEDIATE');

    try {
        const applied = sqlite.pragma('user_version', { simple: true }) as number;

        for (const entry of journal.entries.filter((entry) => entry.idx >= applied).sort((a, b) => a.idx - b.idx)) {
            const statements = fs.readFileSync(join(MIGRATIONS, `${entry.tag}.sql`), 'utf8').split('--> statement-breakpoint');
            statements.filter((statement) => statement.trim() !== '').forEach((statement) => sqlite.exec(statement));
            sqlite.pragma(`user_version = ${entry.idx + 1}`);
        }

        sqlite.exec('COMMIT');
    } catch (error) {
        if (sqlite.inTransaction) {
            sqlite.exec('ROLLBACK');
        }

        throw error;
    }
}

type MetaRow = Omit<typeof tickets.$inferSelect, 'content'>;

class SqliteTx implements Tx {
    readonly tokens: TokenStore;
    readonly configs: ConfigStore;
    readonly outbox: OutboxStore;
    readonly leases: LeaseStore;
    readonly runs: RunStore;

    readonly exports: ExportStore;

    constructor(private readonly db: Db) {
        this.exports = new SqliteExports(db);
        this.tokens = new SqliteTokens(db);
        this.configs = new SqliteConfigs(db);
        this.outbox = new SqliteOutbox(db);
        this.leases = new SqliteLeases(db);
        this.runs = new SqliteRuns(db);
    }

    async ticket(id: string): Promise<Ticket | undefined> {
        const row = this.db.select().from(tickets).where(eq(tickets.id, id)).get();

        return row === undefined ? undefined : { ...this.complete([row])[0]!, content: row.content };
    }

    async tickets({ boards, ids, archived }: TicketFilter): Promise<TicketMeta[]> {
        const where: SQL[] = [];

        if (boards !== undefined) {
            where.push(inArray(tickets.board, boards));
        }

        if (archived !== undefined) {
            where.push(archived ? isNotNull(tickets.archivedAt) : isNull(tickets.archivedAt));
        }

        const select = () => this.db.select(metaColumns).from(tickets);
        const rows = ids === undefined
            ? select().where(and(...where)).all()
            : chunks(ids).flatMap((part) => select().where(and(inArray(tickets.id, part), ...where)).all());

        return this.complete(rows);
    }

    /** Adds the tags and blockers. */
    private complete(rows: MetaRow[]): TicketMeta[] {
        const tags = new Map<string, Record<string, string>>();
        const blockedBy = new Map<string, Ticket['blockedBy']>();

        for (const part of chunks(rows.map((row) => row.id))) {
            for (const tag of this.db.select().from(ticketTags).where(inArray(ticketTags.ticket, part)).all()) {
                tags.set(tag.ticket, { ...tags.get(tag.ticket), [tag.name]: tag.value });
            }

            const found = this.db.select().from(blockers).where(inArray(blockers.ticket, part)).orderBy(asc(blockers.position)).all();

            for (const blocker of found) {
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
        const row = this.db.insert(boardCounters).values({ prefix, last: 1 })
            .onConflictDoUpdate({ target: boardCounters.prefix, set: { last: sql`${boardCounters.last} + 1` } })
            .returning({ last: boardCounters.last })
            .get();

        return row.last;
    }

    async insert(ticket: Ticket, log: LogRecord[]): Promise<void> {
        assertNoNul([ticket, log], 'ticket');
        const { tags: _tags, blockedBy: _blockedBy, ...row } = ticket;

        this.db.insert(tickets).values(row).run();
        this.writeRelated(ticket);
        this.writeLog(ticket, log);
        this.index(ticket);
    }

    async update(ticket: Ticket, expectedVersion: number, log: LogRecord[]): Promise<Ticket> {
        assertNoNul([ticket, log], 'ticket');
        const { tags: _tags, blockedBy: _blockedBy, id, ...row } = ticket;
        const stored = { ...ticket, version: expectedVersion + 1 };
        const before = this.db.select({ title: tickets.title, content: tickets.content }).from(tickets).where(eq(tickets.id, id)).get();
        // sorted by name, as tagText sorts them
        const tagsBefore = this.db.select({ value: ticketTags.value }).from(ticketTags).where(eq(ticketTags.ticket, id)).orderBy(asc(ticketTags.name)).all();
        const result = this.db.update(tickets)
            .set({ ...row, version: stored.version })
            .where(and(eq(tickets.id, id), eq(tickets.version, expectedVersion)))
            .run();

        if (result.changes === 0) {
            const current = this.db.select({ version: tickets.version }).from(tickets).where(eq(tickets.id, id)).get();

            throw current === undefined
                ? new NotFoundError(`Ticket ${id} does not exist`)
                : new ConflictError(`${id} changed since it was read: it is at version ${current.version}, not ${expectedVersion}`);
        }

        this.db.delete(ticketTags).where(eq(ticketTags.ticket, id)).run();
        this.db.delete(blockers).where(eq(blockers.ticket, id)).run();
        this.writeRelated(stored);
        this.writeLog(stored, log);

        // most writes are moves, takes and comments, which change nothing that is searched
        if (before?.title !== stored.title || before.content !== stored.content || tagText(stored.tags) !== tagsBefore.map((tag) => tag.value).join(' ')) {
            this.index(stored);
        }

        return stored;
    }

    private writeRelated(ticket: Ticket): void {
        const tags = Object.entries(ticket.tags).map(([name, value]) => ({ ticket: ticket.id, name, value }));
        const blocked = ticket.blockedBy.map((blocker, position) => ({
            ticket: ticket.id,
            position,
            blockingTicket: blocker.ticket ?? null,
            reason: blocker.reason ?? null,
            at: blocker.at,
        }));

        if (tags.length > 0) {
            this.db.insert(ticketTags).values(tags).run();
        }

        if (blocked.length > 0) {
            this.db.insert(blockers).values(blocked).run();
        }
    }

    private writeLog(ticket: Ticket, log: LogRecord[]): void {
        if (log.length > 0) {
            this.db.insert(ticketLog).values(log.map(({ entry, activity }) => ({
                ticket: ticket.id,
                board: ticket.board,
                at: entry.at,
                type: entry.type,
                entry,
                activity: activity ?? null,
                ...logColumns(entry),
            }))).run();
        }
    }

    /**
     * Rewrites the ticket's row in the search table: title, content, tag values and text attachments. The table
     * is contentless, so the row is found by its rowid in search_rows, and the text isn't stored twice.
     */
    private index(ticket: Pick<Ticket, 'id' | 'title' | 'content' | 'tags'>): void {
        const texts = this.attachmentTexts(ticket.id);
        const existing = this.db.select({ id: searchRows.id }).from(searchRows).where(eq(searchRows.ticket, ticket.id)).get();
        const rowid = existing?.id ?? this.db.insert(searchRows).values({ ticket: ticket.id }).returning({ id: searchRows.id }).get().id;

        if (existing !== undefined) {
            this.db.run(sql`DELETE FROM ticket_search WHERE rowid = ${rowid}`);
        }

        this.db.run(sql`INSERT INTO ticket_search (rowid, title, content, tags, attachments) VALUES (
            ${rowid}, ${ticket.title}, ${ticket.content}, ${tagText(ticket.tags)}, ${texts.join('\n\n')}
        )`);
    }

    private attachmentTexts(ticket: string): string[] {
        return this.db.select({ bytes: attachments.bytes }).from(attachments)
            .where(and(eq(attachments.ticket, ticket), eq(attachments.isText, true)))
            .orderBy(asc(attachments.name))
            .all()
            .map(({ bytes }) => bytes.toString('utf8'));
    }

    private async reindex(id: string): Promise<void> {
        const ticket = await this.ticket(id);

        if (ticket !== undefined) {
            this.index(ticket);
        }
    }

    async log(ticket: string): Promise<LogEntry[]> {
        return this.db.select({ entry: ticketLog.entry }).from(ticketLog)
            .where(eq(ticketLog.ticket, ticket))
            .orderBy(asc(ticketLog.seq))
            .all()
            .map(({ entry }) => entry);
    }

    async activity(board: string, { since, last }: ActivityOptions): Promise<Activity[]> {
        const where = [eq(ticketLog.board, board), isNotNull(ticketLog.activity)];

        if (since !== undefined) {
            where.push(gte(ticketLog.at, since.toISOString()));
        }

        const query = this.db.select({ activity: ticketLog.activity }).from(ticketLog).where(and(...where)).orderBy(desc(ticketLog.seq));
        const rows = last === undefined ? query.all() : query.limit(last).all();

        return rows.map(({ activity }) => activity!).reverse();
    }

    async search(query: SearchQuery, { boards, archived, limit }: SearchOptions): Promise<SearchResult> {
        const quote = (text: string) => `"${text.replaceAll('"', '""')}"`;
        const include = query.terms.filter((term) => ! term.exclude).map((term) => quote(term.text));
        const exclude = query.terms.filter((term) => term.exclude).map((term) => ` NOT ${quote(term.text)}`);
        const match = `(${include.join(' AND ')})${exclude.join('')}`;

        const where = [sql`ticket_search MATCH ${match}`];

        if (boards !== undefined) {
            where.push(boards.length === 0 ? sql`0` : sql`t.board IN (${sql.join(boards.map((board) => sql`${board}`), sql`, `)})`);
        }

        if (archived === false) {
            where.push(sql`t.archived_at IS NULL`);
        }

        const condition = sql.join(where, sql` AND `);
        const from = sql`FROM ticket_search JOIN search_rows r ON r.id = ticket_search.rowid JOIN tickets t ON t.id = r.ticket WHERE ${condition}`;
        const total = this.db.get<{ total: number }>(sql`SELECT count(*) AS total ${from}`).total;
        // bm25 is lower for better matches. Weights as postgres has them: A 1, B 0.4, C 0.2
        const rows = this.db.all<{ id: string; board: string; title: string; status: string; archivedAt: string | null; content: string }>(sql`
            SELECT t.id AS id, t.board AS board, t.title AS title, t.status AS status, t.archived_at AS archivedAt, t.content AS content
            ${from}
            ORDER BY bm25(ticket_search, 1.0, 0.4, 0.4, 0.2), t.id
            LIMIT ${limit}
        `);

        const hits: SearchHit[] = rows.map(({ archivedAt, content, ...row }) => {
            const tags = this.db.select({ name: ticketTags.name, value: ticketTags.value }).from(ticketTags).where(eq(ticketTags.ticket, row.id)).all();
            const fields = [row.title, content, tags.map((tag) => tag.value).join(' ')];
            // the index keeps no text, so the snippet is made here. Attachments are only read when nothing else matched
            const shown = snippet(fields, query.terms);
            const matched = shown.includes('[') ? shown : snippet([...this.attachmentTexts(row.id), ...fields], query.terms);

            return { ...row, archived: archivedAt !== null, snippet: matched };
        });

        return { total, hits };
    }

    async attachments(ticket: string): Promise<AttachmentInfo[]> {
        return this.db.select(infoColumns).from(attachments).where(eq(attachments.ticket, ticket)).orderBy(asc(attachments.name)).all();
    }

    async attachment(ticket: string, name: string): Promise<{ info: AttachmentInfo; bytes: Uint8Array } | undefined> {
        const row = this.db.select({ ...infoColumns, data: attachments.bytes }).from(attachments)
            .where(and(eq(attachments.ticket, ticket), eq(attachments.name, name)))
            .get();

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

        this.db.insert(attachments).values({ ticket, name, ...values })
            .onConflictDoUpdate({ target: [attachments.ticket, attachments.name], set: values })
            .run();
        await this.reindex(ticket);

        return info;
    }

    async deleteAttachment(ticket: string, name: string): Promise<boolean> {
        const result = this.db.delete(attachments).where(and(eq(attachments.ticket, ticket), eq(attachments.name, name))).run();

        if (result.changes > 0) {
            await this.reindex(ticket);
        }

        return result.changes > 0;
    }
}

const infoColumns = {
    name: attachments.name,
    bytes: attachments.size,
    sha256: attachments.sha256,
    isText: attachments.isText,
    updatedAt: attachments.updatedAt,
};

class SqliteTokens implements TokenStore {
    constructor(private readonly db: Db) {}

    async insert(token: TokenRecord, secretHash: string): Promise<void> {
        this.db.insert(tokens).values({ ...token, secretHash }).run();
    }

    async bySecret(secretHash: string): Promise<TokenRecord | undefined> {
        const row = this.db.select(tokenColumns).from(tokens).where(eq(tokens.secretHash, secretHash)).get();
        return row && { ...row, scope: row.scope ?? null, boards: row.boards ?? null };
    }

    async byId(id: string): Promise<TokenRecord | undefined> {
        const row = this.db.select(tokenColumns).from(tokens).where(eq(tokens.id, id)).get();
        return row && { ...row, scope: row.scope ?? null, boards: row.boards ?? null };
    }

    async prune(before: string): Promise<number> {
        return this.db.delete(tokens)
            .where(and(eq(tokens.role, 'agent'), sql`coalesce(${tokens.revokedAt}, ${tokens.expiresAt}) < ${before}`))
            .run().changes;
    }

    async list(): Promise<TokenRecord[]> {
        return this.db.select(tokenColumns).from(tokens).orderBy(desc(tokens.createdAt), asc(tokens.id)).all()
            .map((row) => ({ ...row, scope: row.scope ?? null, boards: row.boards ?? null }));
    }

    async revoke(id: string, at: string): Promise<boolean> {
        return this.db.update(tokens).set({ revokedAt: at }).where(and(eq(tokens.id, id), isNull(tokens.revokedAt))).run().changes > 0;
    }

    async seen(id: string, at: string): Promise<void> {
        this.db.update(tokens).set({ lastSeenAt: at }).where(eq(tokens.id, id)).run();
    }

    async revokeForTicket(ticket: string, at: string): Promise<number> {
        return this.db.update(tokens).set({ revokedAt: at })
            .where(and(eq(tokens.role, 'agent'), isNull(tokens.revokedAt), sql`json_extract(${tokens.scope}, '$.ticket') = ${ticket}`))
            .run().changes;
    }
}

const { secretHash: _secretHash, ...tokenColumns } = getTableColumns(tokens);

class SqliteConfigs implements ConfigStore {
    constructor(private readonly db: Db) {}

    async current(): Promise<ConfigVersion | undefined> {
        return this.db.select().from(configVersions).orderBy(desc(configVersions.version)).limit(1).get();
    }

    async add(config: unknown, appliedBy: string, appliedAt: string): Promise<ConfigVersion> {
        assertNoNul(config, 'config');
        const version = ((await this.current())?.version ?? 0) + 1;
        const row = { version, config, appliedBy, appliedAt };
        this.db.insert(configVersions).values(row).run();
        return row;
    }
}

class SqliteExports implements ExportStore {
    constructor(private readonly db: Db) {}

    async empty(): Promise<boolean> {
        return this.db.select({ id: tickets.id }).from(tickets).limit(1).get() === undefined
            && this.db.select({ prefix: boardCounters.prefix }).from(boardCounters).limit(1).get() === undefined
            && this.db.select({ version: configVersions.version }).from(configVersions).limit(1).get() === undefined;
    }

    async configs(): Promise<ConfigVersion[]> {
        return this.db.select().from(configVersions).orderBy(asc(configVersions.version)).all();
    }

    async putConfig(config: ConfigVersion): Promise<void> {
        assertNoNul(config, 'config');
        this.db.insert(configVersions).values(config).run();
    }

    async counters(): Promise<Record<string, number>> {
        return Object.fromEntries(this.db.select().from(boardCounters).orderBy(asc(boardCounters.prefix)).all().map((row) => [row.prefix, row.last]));
    }

    async putCounter(prefix: string, last: number): Promise<void> {
        this.db.insert(boardCounters).values({ prefix, last }).run();
    }

    async tokens(): Promise<StoredToken[]> {
        return this.db.select().from(tokens).orderBy(asc(tokens.createdAt), asc(tokens.id)).all()
            .map((row) => ({ ...row, scope: row.scope ?? null, boards: row.boards ?? null }));
    }

    async ticketIds(): Promise<string[]> {
        return this.db.select({ id: tickets.id }).from(tickets).orderBy(asc(tickets.id)).all().map((row) => row.id);
    }

    async log(after: number, limit: number): Promise<(StoredLog & { seq: number })[]> {
        return this.db.select().from(ticketLog).where(gt(ticketLog.seq, after)).orderBy(asc(ticketLog.seq)).limit(limit).all()
            .map(({ seq, ticket, board, entry, activity }) => ({ seq, ticket, board, entry, activity: activity ?? null }));
    }

    async runs(after: { startedAt: string; id: string } | undefined, limit: number): Promise<Run[]> {
        const rows = this.db.select().from(runs)
            .where(after === undefined ? undefined : afterRun(after))
            .orderBy(asc(runs.startedAt), asc(runs.id))
            .limit(limit)
            .all();

        return withModels(this.db, rows);
    }

    async putRuns(list: Run[]): Promise<void> {
        assertNoNul(list, 'run');

        for (const { models, ...row } of list) {
            this.db.insert(runs).values(row).run();
            const rows = runModelRows(row.id, models);

            if (rows.length > 0) {
                this.db.insert(runModels).values(rows).run();
            }
        }
    }

    async putLog(log: StoredLog[]): Promise<void> {
        assertNoNul(log, 'log');

        for (const part of chunks(log)) {
            this.db.insert(ticketLog).values(part.map(({ ticket, board, entry, activity }) => ({ ticket, board, at: entry.at, type: entry.type, entry, activity, ...logColumns(entry) }))).run();
        }
    }
}

function afterRun(after: { startedAt: string; id: string }): SQL {
    return sql`(${runs.startedAt} > ${after.startedAt} OR (${runs.startedAt} = ${after.startedAt} AND ${runs.id} > ${after.id}))`;
}

function withModels(db: Db, rows: RunRecord[]): Run[] {
    const models = new Map<string, RunModelUsage[]>();

    for (const part of chunks(rows.map((row) => row.id))) {
        for (const row of db.select().from(runModels).where(inArray(runModels.runId, part)).orderBy(asc(runModels.runId), asc(runModels.model)).all()) {
            models.set(row.runId, [...models.get(row.runId) ?? [], {
                model: row.model, input: row.inputTokens, output: row.outputTokens, cacheRead: row.cacheReadTokens, cacheWrite: row.cacheWriteTokens, costUsd: row.costUsd,
            }]);
        }
    }

    return rows.map((row) => ({ ...row, models: models.get(row.id) ?? [] }));
}

class SqliteRuns implements RunStore {
    constructor(private readonly db: Db) {}

    async start(run: RunStart): Promise<void> {
        assertNoNul(run, 'run');
        this.db.insert(runs).values(run).run();
    }

    async end(id: string, end: RunEnd): Promise<boolean> {
        assertNoNul(end, 'run');
        const done = this.db.update(runs).set(runEndColumns(end)).where(and(eq(runs.id, id), isNull(runs.endedAt))).run().changes > 0;
        const rows = runModelRows(id, end.usage?.models);

        if (done && rows.length > 0) {
            this.db.insert(runModels).values(rows).run();
        }

        return done;
    }

    async get(id: string): Promise<Run | undefined> {
        const row = this.db.select().from(runs).where(eq(runs.id, id)).get();
        return row === undefined ? undefined : withModels(this.db, [row])[0];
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

        return this.db.select().from(runs).where(and(...where)).orderBy(asc(runs.startedAt), asc(runs.id)).limit(Math.min(limit ?? RUN_LIMIT, RUN_LIMIT_MAX)).all();
    }
}

class SqliteOutbox implements OutboxStore {
    constructor(private readonly db: Db) {}

    async add(notification: Notification, at: string, { once = false }: { once?: boolean } = {}): Promise<boolean> {
        assertNoNul(notification, 'notification');
        const hourBefore = new Date(Date.parse(at) - 3_600_000).toISOString();
        const recent = this.db.select({ id: outbox.id }).from(outbox)
            .where(once ? eq(outbox.key, notification.key) : and(eq(outbox.key, notification.key), gte(outbox.createdAt, hourBefore)))
            .limit(1)
            .get();

        if (recent !== undefined) {
            return false;
        }

        this.db.insert(outbox).values({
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
        }).run();

        return true;
    }

    async claim(at: string, limit: number, leaseUntil: string): Promise<OutboxEntry[]> {
        const due = this.db.select().from(outbox)
            .where(and(isNull(outbox.doneAt), sql`${outbox.nextAttemptAt} <= ${at}`))
            .orderBy(asc(outbox.id))
            .limit(limit)
            .all();

        if (due.length > 0) {
            this.db.update(outbox).set({ nextAttemptAt: leaseUntil }).where(inArray(outbox.id, due.map((row) => row.id))).run();
        }

        return due.map(toEntry);
    }

    async attempted(id: number, { delivered, failed, error, nextAttemptAt, done }: { delivered: string[]; failed: string[]; error: string | null; nextAttemptAt: string; done: boolean }, at: string): Promise<void> {
        this.db.update(outbox)
            .set({ delivered, failed, lastError: error, nextAttemptAt, attempts: sql`${outbox.attempts} + 1`, doneAt: done ? at : null })
            .where(eq(outbox.id, id))
            .run();
    }

    async count(prefix: string, since: string): Promise<number> {
        return this.db.get<{ count: number }>(sql`SELECT count(*) AS count FROM outbox WHERE key LIKE ${likePrefix(prefix)} ESCAPE '\\' AND created_at >= ${since}`).count;
    }

    async list(limit: number): Promise<OutboxEntry[]> {
        return this.db.select().from(outbox).orderBy(desc(outbox.id)).limit(limit).all().map(toEntry);
    }

    async prune(before: string, onceBefore: string): Promise<number> {
        return this.db.delete(outbox).where(and(
            isNotNull(outbox.doneAt),
            sql`${outbox.doneAt} < CASE WHEN ${outbox.once} THEN ${onceBefore} ELSE ${before} END`,
        )).run().changes;
    }
}

class SqliteLeases implements LeaseStore {
    constructor(private readonly db: Db) {}

    async take(name: string, holder: string, at: string, until: string): Promise<boolean> {
        const taken = this.db.insert(leases).values({ name, holder, until })
            .onConflictDoUpdate({
                target: leases.name,
                set: { holder, until },
                setWhere: sql`${leases.holder} = ${holder} OR ${leases.until} <= ${at}`,
            })
            .returning({ name: leases.name })
            .all();

        return taken.length > 0;
    }

    async release(name: string, holder: string): Promise<void> {
        this.db.delete(leases).where(and(eq(leases.name, name), eq(leases.holder, holder))).run();
    }
}

function toEntry(row: typeof outbox.$inferSelect): OutboxEntry {
    const { ticket, ...rest } = row;
    return { ...rest, ...(ticket === null ? {} : { ticket }) };
}
