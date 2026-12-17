import { sql } from 'drizzle-orm';
import { bigint, boolean, customType, doublePrecision, index, integer, json, pgTable, primaryKey } from 'drizzle-orm/pg-core';
import type { Activity, Hitl, Level, LogEntry, PendingMove, Role, RunOutcome, TokenScope } from '@kanban-agents/core';

/**
 * Text compared byte by byte, as sqlite does, whatever the database's locale: IDs, names and ISO times sort the
 * same on both stores.
 */
const text = customType<{ data: string }>({ dataType: () => 'text COLLATE "C"' });
const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
/** Written by the store, with the title as A, the markdown and tag values as B, and text attachments as C. */
const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });

/**
 * The same tables as sqlite's. JSON columns are json, not jsonb, so the order of keys is kept. The markdown and the
 * search vector are last, so reading the others never has to step over them.
 */
export const tickets = pgTable('tickets', {
    id: text('id').primaryKey(),
    board: text('board').notNull(),
    title: text('title').notNull(),
    status: text('status').notNull(),
    priority: integer('priority').notNull(),
    assignees: json('assignees').$type<string[]>().notNull(),
    takenAt: text('taken_at'),
    waitUntil: text('wait_until'),
    hold: json('hold').$type<{ by: string; at: string; token?: string | undefined; run?: string | undefined }>(),
    pendingMove: json('pending_move').$type<PendingMove>(),
    visits: json('visits').$type<Record<string, number>>().notNull(),
    version: integer('version').notNull(),
    createdBy: text('created_by'),
    createdByToken: text('created_by_token'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    archivedAt: text('archived_at'),
    content: text('content').notNull(),
    search: tsvector('search'),
}, (table) => [
    index('tickets_board').on(table.board, table.archivedAt),
    // every call loads the unarchived tickets
    index('tickets_open').on(table.board).where(sql`${table.archivedAt} IS NULL`),
    index('tickets_search').using('gin', table.search),
]);

export const ticketTags = pgTable('ticket_tags', {
    ticket: text('ticket').notNull().references(() => tickets.id),
    name: text('name').notNull(),
    value: text('value').notNull(),
}, (table) => [primaryKey({ columns: [table.ticket, table.name] }), index('ticket_tags_value').on(table.name, table.value)]);

/** In the order they were added. */
export const blockers = pgTable('blockers', {
    ticket: text('ticket').notNull().references(() => tickets.id),
    position: integer('position').notNull(),
    blockingTicket: text('blocking_ticket'),
    reason: text('reason'),
    at: text('at').notNull(),
}, (table) => [primaryKey({ columns: [table.ticket, table.position] }), index('blockers_blocking').on(table.blockingTicket)]);

/** Every event of every ticket. Takes, moves and releases also carry the board's activity line. */
export const ticketLog = pgTable('ticket_log', {
    seq: bigint('seq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    ticket: text('ticket').notNull().references(() => tickets.id),
    board: text('board').notNull(),
    at: text('at').notNull(),
    type: text('type').notNull(),
    entry: json('entry').$type<LogEntry>().notNull(),
    activity: json('activity').$type<Activity>(),
    // copied from the entry, for reads. Null for entries from before they were recorded, or that have none
    hitl: text('hitl').$type<Hitl>(),
    run: text('run'),
    role: text('role').$type<Role>(),
}, (table) => [
    index('ticket_log_ticket').on(table.ticket, table.seq),
    index('ticket_log_board').on(table.board, table.at),
    index('ticket_log_hitl').on(table.board, table.hitl, table.at),
    index('ticket_log_run').on(table.run),
]);

export const attachments = pgTable('attachments', {
    ticket: text('ticket').notNull().references(() => tickets.id),
    /** May include subfolders, such as reviews/1.md. */
    name: text('name').notNull(),
    bytes: bytea('bytes').notNull(),
    size: integer('size').notNull(),
    sha256: text('sha256').notNull(),
    isText: boolean('is_text').notNull(),
    updatedAt: text('updated_at').notNull(),
}, (table) => [primaryKey({ columns: [table.ticket, table.name] })]);

/** The last ticket number of each prefix. */
export const boardCounters = pgTable('board_counters', {
    prefix: text('prefix').primaryKey(),
    last: integer('last').notNull(),
});

/** API tokens. Only the sha256 of each secret is kept. */
export const tokens = pgTable('tokens', {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    role: text('role').$type<Role>().notNull(),
    secretHash: text('secret_hash').notNull().unique(),
    scope: json('scope').$type<TokenScope>(),
    /** A dispatcher's boards. Null: every board. */
    boards: json('boards').$type<string[]>(),
    createdBy: text('created_by'),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at'),
    revokedAt: text('revoked_at'),
    lastSeenAt: text('last_seen_at'),
});

/** Every board config that was applied. The highest version is the current one. */
export const configVersions = pgTable('config_versions', {
    version: integer('version').primaryKey(),
    config: json('config').$type<unknown>().notNull(),
    appliedBy: text('applied_by').notNull(),
    appliedAt: text('applied_at').notNull(),
});

/** Notifications waiting to reach their sinks, and the ones that did, until they are pruned. */
export const outbox = pgTable('outbox', {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    key: text('key').notNull(),
    level: text('level').$type<Level>().notNull(),
    message: text('message').notNull(),
    ticket: text('ticket'),
    createdAt: text('created_at').notNull(),
    delivered: json('delivered').$type<string[]>().notNull(),
    failed: json('failed').$type<string[]>().notNull(),
    once: boolean('once').notNull(),
    attempts: integer('attempts').notNull(),
    nextAttemptAt: text('next_attempt_at').notNull(),
    lastError: text('last_error'),
    doneAt: text('done_at'),
}, (table) => [index('outbox_key').on(table.key, table.createdAt), index('outbox_due').on(table.doneAt, table.nextAttemptAt)]);

/** Work that one process at a time does, such as the server's workers, and until when its holder has it. */
export const leases = pgTable('leases', {
    name: text('name').primaryKey(),
    holder: text('holder').notNull(),
    until: text('until').notNull(),
});

/** One row per dispatched run: written by its hold, completed once by its commit or abort, and never changed after. */
export const runs = pgTable('runs', {
    id: text('id').primaryKey(),
    ticket: text('ticket').notNull(),
    board: text('board').notNull(),
    dispatcher: text('dispatcher').notNull(),
    holder: text('holder').notNull(),
    startStatus: text('start_status').notNull(),
    agent: text('agent'),
    model: text('model'),
    attempt: integer('attempt'),
    startedAt: text('started_at').notNull(),
    endedAt: text('ended_at'),
    endStatus: text('end_status'),
    outcome: text('outcome').$type<RunOutcome>(),
    agentMs: bigint('agent_ms', { mode: 'number' }),
    apiMs: bigint('api_ms', { mode: 'number' }),
    turns: integer('turns'),
    sessionId: text('session_id'),
    inputTokens: bigint('input_tokens', { mode: 'number' }),
    outputTokens: bigint('output_tokens', { mode: 'number' }),
    cacheReadTokens: bigint('cache_read_tokens', { mode: 'number' }),
    cacheWriteTokens: bigint('cache_write_tokens', { mode: 'number' }),
    costUsd: doublePrecision('cost_usd'),
}, (table) => [
    index('runs_board').on(table.board, table.startedAt),
    index('runs_ticket').on(table.ticket, table.startedAt),
    index('runs_status').on(table.board, table.startStatus, table.startedAt),
    index('runs_open').on(table.startedAt).where(sql`${table.endedAt} IS NULL`),
]);

/** What each model did in a run, from the result's modelUsage. */
export const runModels = pgTable('run_models', {
    runId: text('run_id').notNull().references(() => runs.id),
    model: text('model').notNull(),
    inputTokens: bigint('input_tokens', { mode: 'number' }).notNull(),
    outputTokens: bigint('output_tokens', { mode: 'number' }).notNull(),
    cacheReadTokens: bigint('cache_read_tokens', { mode: 'number' }).notNull(),
    cacheWriteTokens: bigint('cache_write_tokens', { mode: 'number' }).notNull(),
    costUsd: doublePrecision('cost_usd').notNull(),
}, (table) => [primaryKey({ columns: [table.runId, table.model] }), index('run_models_model').on(table.model, table.runId)]);
