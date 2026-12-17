import { sql } from 'drizzle-orm';
import { blob, index, integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { Activity, Hitl, Level, LogEntry, PendingMove, Role, RunOutcome, TokenScope } from '@kanban-agents/core';

/**
 * One row per ticket. Tags and blockers have their own tables. Times are ISO strings, which sort as they should.
 * The markdown is the last column, so reading the others never has to step over it.
 */
export const tickets = sqliteTable('tickets', {
    id: text('id').primaryKey(),
    board: text('board').notNull(),
    title: text('title').notNull(),
    status: text('status').notNull(),
    priority: integer('priority').notNull(),
    assignees: text('assignees', { mode: 'json' }).$type<string[]>().notNull(),
    takenAt: text('taken_at'),
    waitUntil: text('wait_until'),
    hold: text('hold', { mode: 'json' }).$type<{ by: string; at: string; token?: string | undefined; run?: string | undefined }>(),
    pendingMove: text('pending_move', { mode: 'json' }).$type<PendingMove>(),
    visits: text('visits', { mode: 'json' }).$type<Record<string, number>>().notNull(),
    version: integer('version').notNull(),
    createdBy: text('created_by'),
    createdByToken: text('created_by_token'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    archivedAt: text('archived_at'),
    content: text('content').notNull(),
}, (table) => [
    index('tickets_board').on(table.board, table.archivedAt),
    // every call loads the unarchived tickets
    index('tickets_open').on(table.board).where(sql`${table.archivedAt} IS NULL`),
]);

export const ticketTags = sqliteTable('ticket_tags', {
    ticket: text('ticket').notNull().references(() => tickets.id),
    name: text('name').notNull(),
    value: text('value').notNull(),
}, (table) => [primaryKey({ columns: [table.ticket, table.name] }), index('ticket_tags_value').on(table.name, table.value)]);

/** In the order they were added. */
export const blockers = sqliteTable('blockers', {
    ticket: text('ticket').notNull().references(() => tickets.id),
    position: integer('position').notNull(),
    blockingTicket: text('blocking_ticket'),
    reason: text('reason'),
    at: text('at').notNull(),
}, (table) => [primaryKey({ columns: [table.ticket, table.position] }), index('blockers_blocking').on(table.blockingTicket)]);

/** Every event of every ticket. Takes, moves and releases also carry the board's activity line. */
export const ticketLog = sqliteTable('ticket_log', {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    ticket: text('ticket').notNull().references(() => tickets.id),
    board: text('board').notNull(),
    at: text('at').notNull(),
    type: text('type').notNull(),
    entry: text('entry', { mode: 'json' }).$type<LogEntry>().notNull(),
    activity: text('activity', { mode: 'json' }).$type<Activity>(),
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

export const attachments = sqliteTable('attachments', {
    ticket: text('ticket').notNull().references(() => tickets.id),
    /** May include subfolders, such as reviews/1.md. */
    name: text('name').notNull(),
    bytes: blob('bytes', { mode: 'buffer' }).notNull(),
    size: integer('size').notNull(),
    sha256: text('sha256').notNull(),
    isText: integer('is_text', { mode: 'boolean' }).notNull(),
    updatedAt: text('updated_at').notNull(),
}, (table) => [primaryKey({ columns: [table.ticket, table.name] })]);

/** The last ticket number of each prefix. */
export const boardCounters = sqliteTable('board_counters', {
    prefix: text('prefix').primaryKey(),
    last: integer('last').notNull(),
});

/**
 * Which row of the ticket_search table holds which ticket. The search table is contentless and only knows rowids,
 * which this keeps stable.
 */
export const searchRows = sqliteTable('search_rows', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ticket: text('ticket').notNull().unique().references(() => tickets.id),
});

/** API tokens. Only the sha256 of each secret is kept. */
export const tokens = sqliteTable('tokens', {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    role: text('role').$type<Role>().notNull(),
    secretHash: text('secret_hash').notNull().unique(),
    scope: text('scope', { mode: 'json' }).$type<TokenScope>(),
    /** A dispatcher's boards. Null: every board. */
    boards: text('boards', { mode: 'json' }).$type<string[]>(),
    createdBy: text('created_by'),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at'),
    revokedAt: text('revoked_at'),
    lastSeenAt: text('last_seen_at'),
});

/** Every board config that was applied. The highest version is the current one. */
export const configVersions = sqliteTable('config_versions', {
    version: integer('version').primaryKey(),
    config: text('config', { mode: 'json' }).$type<unknown>().notNull(),
    appliedBy: text('applied_by').notNull(),
    appliedAt: text('applied_at').notNull(),
});

/** Notifications waiting to reach their sinks, and the ones that did, until they are pruned. */
export const outbox = sqliteTable('outbox', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    key: text('key').notNull(),
    level: text('level').$type<Level>().notNull(),
    message: text('message').notNull(),
    ticket: text('ticket'),
    createdAt: text('created_at').notNull(),
    delivered: text('delivered', { mode: 'json' }).$type<string[]>().notNull(),
    failed: text('failed', { mode: 'json' }).$type<string[]>().notNull().default(sql`'[]'`),
    once: integer('once', { mode: 'boolean' }).notNull().default(false),
    attempts: integer('attempts').notNull(),
    nextAttemptAt: text('next_attempt_at').notNull(),
    lastError: text('last_error'),
    doneAt: text('done_at'),
}, (table) => [index('outbox_key').on(table.key, table.createdAt), index('outbox_due').on(table.doneAt, table.nextAttemptAt)]);

/** Work that one process at a time does, such as the server's workers, and until when its holder has it. */
export const leases = sqliteTable('leases', {
    name: text('name').primaryKey(),
    holder: text('holder').notNull(),
    until: text('until').notNull(),
});

/** One row per dispatched run: written by its hold, completed once by its commit or abort, and never changed after. */
export const runs = sqliteTable('runs', {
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
    agentMs: integer('agent_ms'),
    apiMs: integer('api_ms'),
    turns: integer('turns'),
    sessionId: text('session_id'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    cacheReadTokens: integer('cache_read_tokens'),
    cacheWriteTokens: integer('cache_write_tokens'),
    costUsd: real('cost_usd'),
}, (table) => [
    index('runs_board').on(table.board, table.startedAt),
    index('runs_ticket').on(table.ticket, table.startedAt),
    index('runs_status').on(table.board, table.startStatus, table.startedAt),
    index('runs_open').on(table.startedAt).where(sql`${table.endedAt} IS NULL`),
]);

/** What each model did in a run, from the result's modelUsage. */
export const runModels = sqliteTable('run_models', {
    runId: text('run_id').notNull().references(() => runs.id),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull(),
    outputTokens: integer('output_tokens').notNull(),
    cacheReadTokens: integer('cache_read_tokens').notNull(),
    cacheWriteTokens: integer('cache_write_tokens').notNull(),
    costUsd: real('cost_usd').notNull(),
}, (table) => [primaryKey({ columns: [table.runId, table.model] }), index('run_models_model').on(table.model, table.runId)]);
