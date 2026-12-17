import { z } from '@hono/zod-openapi';

/** The API's shapes. They are also what the kanban CLI prints, so they only grow, they don't change. */

const date = z.string().openapi({ format: 'date-time' });

export const ErrorSchema = z.object({
    error: z.string().openapi({ example: 'NotFoundError' }),
    message: z.string(),
    /** The exit code of the kanban CLI. */
    code: z.int(),
}).openapi('Error');

const BlockerSchema = z.object({
    ticket: z.string().optional(),
    reason: z.string().optional(),
    at: date,
});

const BlockerStateSchema = BlockerSchema.extend({
    status: z.string().nullable(),
    blocking: z.boolean(),
}).openapi('BlockerState');

export const TicketSummarySchema = z.object({
    id: z.string(),
    board: z.string(),
    title: z.string(),
    status: z.string(),
    priority: z.int(),
    tags: z.record(z.string(), z.string()),
    assignees: z.array(z.string()),
    takenAt: date.nullable(),
    waitUntil: date.nullable(),
    blockedBy: z.array(BlockerSchema),
    hold: z.object({ by: z.string(), at: date, token: z.string().optional() }).nullable(),
    pendingMove: z.object({
        to: z.string(),
        at: date,
        author: z.string().optional(),
        comment: z.string().optional(),
        assignees: z.array(z.string()).optional(),
        take: z.boolean().optional(),
        delayMinutes: z.number().optional(),
        owner: z.boolean().optional(),
    }).nullable(),
    version: z.int(),
    createdBy: z.string().nullable(),
    createdAt: date,
    updatedAt: date,
    archivedAt: date.nullable(),
    column: z.string(),
    blocked: z.boolean(),
    looping: z.boolean(),
    archived: z.boolean(),
}).openapi('TicketSummary');

export const AttachmentSchema = z.object({
    name: z.string(),
    bytes: z.int(),
    sha256: z.string(),
    isText: z.boolean(),
    updatedAt: date,
}).openapi('Attachment');

/** Entries have a type and a time, and more fields that depend on the type. */
export const LogEntrySchema = z.looseObject({
    at: date,
    type: z.string(),
    author: z.string().optional(),
    role: z.enum(['human', 'dispatcher', 'agent']).optional(),
    agent: z.string().optional(),
    run: z.string().optional(),
}).openapi('LogEntry');

export const TicketDetailsSchema = TicketSummarySchema.extend({
    /** How many times it entered its current status. */
    visits: z.int(),
    attachments: z.array(AttachmentSchema),
    blockedBy: z.array(BlockerStateSchema),
    edges: z.record(z.string(), z.string()),
    /** Where it could move if the board wasn't at its WIP limit. */
    full: z.array(z.string()),
    log: z.array(LogEntrySchema),
}).openapi('TicketDetails');

export const BoardSchema = z.object({
    id: z.string(),
    prefix: z.string(),
    label: z.string(),
    wip: z.int(),
    wipLimit: z.int().nullable(),
    workflow: z.string().nullable(),
}).openapi('Board');

export const StatusSchema = z.object({
    id: z.string(),
    label: z.string(),
    column: z.string(),
    start: z.boolean(),
    end: z.boolean(),
    staleAfterMinutes: z.number().nullable(),
    takenStaleAfterMinutes: z.number().nullable(),
    hitl: z.union([z.literal(false), z.enum(['by-design', 'on-error'])]),
    loopingAfterVisits: z.int().nullable(),
    delayMinutes: z.number().nullable(),
    edges: z.record(z.string(), z.string()),
}).openapi('Status');

export const ColumnSchema = z.object({
    id: z.string(),
    label: z.string(),
    start: z.boolean(),
    end: z.boolean(),
    total: z.int(),
    tickets: z.array(TicketSummarySchema),
}).openapi('Column');

export const ActivitySchema = z.object({
    at: date,
    ticket: z.string(),
    type: z.enum(['take', 'move', 'release']),
    from: z.string(),
    to: z.string(),
    pulled: z.boolean(),
    author: z.string().optional(),
}).openapi('Activity');

export const HealthSchema = z.object({
    healthy: z.boolean(),
    problems: z.array(z.string()),
    minutes: z.number(),
    pulled: z.int(),
    moved: z.int(),
    queue: z.int(),
    taken: z.int(),
    delayed: z.int(),
    blocked: z.int(),
    withPeople: z.int(),
    stale: z.array(z.string()),
    looping: z.array(z.string()),
}).openapi('Health');

export const StaleSchema = z.object({
    id: z.string(),
    title: z.string(),
    status: z.string(),
    assignees: z.array(z.string()),
    takenAt: date.nullable(),
    idleMinutes: z.int(),
    limitMinutes: z.number(),
}).openapi('Stale');

export const BlockedSchema = z.object({
    id: z.string(),
    blockedBy: z.array(BlockerStateSchema),
}).openapi('Blocked');

export const SearchResultSchema = z.object({
    total: z.int(),
    hits: z.array(z.object({
        id: z.string(),
        board: z.string(),
        title: z.string(),
        status: z.string(),
        archived: z.boolean(),
        snippet: z.string(),
    })),
}).openapi('SearchResult');

export const TokenSchema = z.object({
    id: z.string(),
    name: z.string(),
    role: z.enum(['human', 'dispatcher', 'agent']),
    scope: z.object({ ticket: z.string(), agent: z.string(), run: z.string(), holdAt: date }).nullable(),
    boards: z.array(z.string()).nullable().openapi({ description: 'The boards a dispatcher may change tickets on. null: every board' }),
    createdBy: z.string().nullable(),
    createdAt: date,
    expiresAt: date.nullable(),
    revokedAt: date.nullable(),
    lastSeenAt: date.nullable(),
}).openapi('Token');

/** Only returned when a token is created. */
export const NewTokenSchema = TokenSchema.extend({ token: z.string() }).openapi('NewToken');

export const OutboxEntrySchema = z.object({
    id: z.int(),
    key: z.string(),
    level: z.enum(['info', 'action', 'warn', 'error', 'critical']),
    message: z.string(),
    ticket: z.string().optional(),
    createdAt: date,
    /** The sinks it reached. */
    delivered: z.array(z.string()),
    /** The sinks that refused it for good. */
    failed: z.array(z.string()),
    once: z.boolean(),
    attempts: z.int(),
    nextAttemptAt: date,
    lastError: z.string().nullable(),
    doneAt: date.nullable(),
}).openapi('OutboxEntry');
export type OutboxEntryInfo = z.infer<typeof OutboxEntrySchema>;

export const ConfigVersionSchema = z.object({
    version: z.int(),
    config: z.unknown(),
    appliedBy: z.string(),
    appliedAt: date,
}).openapi('ConfigVersion');

/** Core owns the list, and the server's tests check that this one is the same: this package doesn't depend on core. */
export const RUN_OUTCOME_VALUES = [
    'moved', 'committed', 'failed', 'timed-out', 'paused', 'no-prompt', 'conflict', 'blocked', 'retry', 'no-fit', 'lost', 'unreachable', 'aborted',
] as const;

export const RunModelSchema = z.object({
    model: z.string(),
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheWrite: z.number(),
    costUsd: z.number(),
}).openapi('RunModel');

export const RunSchema = z.object({
    id: z.string(),
    ticket: z.string(),
    board: z.string(),
    dispatcher: z.string(),
    holder: z.string(),
    startStatus: z.string(),
    agent: z.string().nullable(),
    model: z.string().nullable().openapi({ description: 'The model the config asked for' }),
    attempt: z.int().nullable(),
    startedAt: date,
    endedAt: date.nullable(),
    endStatus: z.string().nullable(),
    outcome: z.enum(RUN_OUTCOME_VALUES).nullable(),
    agentMs: z.number().nullable(),
    apiMs: z.number().nullable(),
    turns: z.number().nullable(),
    sessionId: z.string().nullable(),
    inputTokens: z.number().nullable(),
    outputTokens: z.number().nullable(),
    cacheReadTokens: z.number().nullable(),
    cacheWriteTokens: z.number().nullable(),
    costUsd: z.number().nullable(),
}).openapi('Run');
export type RunInfo = z.infer<typeof RunSchema>;

/** One run with the models it used, which are what actually ran. */
export const RunDetailsSchema = RunSchema.extend({ models: z.array(RunModelSchema) }).openapi('RunDetails');
export type RunDetailsInfo = z.infer<typeof RunDetailsSchema>;

export const ArchivedSchema = z.object({ id: z.string(), updatedAt: date, archivedAt: date.nullable() }).openapi('Archived');

export const CallerSchema = z.object({
    name: z.string(),
    role: z.enum(['human', 'dispatcher', 'agent']),
    scope: z.object({ ticket: z.string(), agent: z.string(), run: z.string(), holdAt: date }).nullable(),
    boards: z.array(z.string()).nullable().openapi({ description: 'The boards a dispatcher may change tickets on. null: every board' }),
}).openapi('Caller');

export type TicketSummary = z.infer<typeof TicketSummarySchema>;
export type TicketDetails = z.infer<typeof TicketDetailsSchema>;
export type AttachmentInfo = z.infer<typeof AttachmentSchema>;
export type LogEntryInfo = z.infer<typeof LogEntrySchema>;
export type BoardInfo = z.infer<typeof BoardSchema>;
export type StatusInfo = z.infer<typeof StatusSchema>;
export type ColumnInfo = z.infer<typeof ColumnSchema>;
export type ActivityInfo = z.infer<typeof ActivitySchema>;
export type HealthInfo = z.infer<typeof HealthSchema>;
export type StaleInfo = z.infer<typeof StaleSchema>;
export type BlockedInfo = z.infer<typeof BlockedSchema>;
export type SearchResultInfo = z.infer<typeof SearchResultSchema>;
export type TokenInfo = z.infer<typeof TokenSchema>;
export type NewTokenInfo = z.infer<typeof NewTokenSchema>;
export type ConfigVersionInfo = z.infer<typeof ConfigVersionSchema>;
export type ArchivedInfo = z.infer<typeof ArchivedSchema>;
export type CallerInfo = z.infer<typeof CallerSchema>;

export const AttachedSchema = z.object({ attachment: AttachmentSchema, version: z.int() }).openapi('Attached');
export const DetachedSchema = z.object({ attachments: z.array(AttachmentSchema), version: z.int() }).openapi('Detached');
export type AttachedInfo = z.infer<typeof AttachedSchema>;
export type DetachedInfo = z.infer<typeof DetachedSchema>;
export type ErrorBody = z.infer<typeof ErrorSchema>;

/** What an import restored: the counts from the export's manifest, which every one was checked against. */
export const ImportedSchema = z.object({
    exportedAt: date,
    exportedBy: z.string(),
    configs: z.int(),
    tokens: z.int(),
    tickets: z.int(),
    attachments: z.int(),
    runs: z.int(),
    log: z.int(),
}).openapi('Imported');
export type ImportedInfo = z.infer<typeof ImportedSchema>;

export * from './archive.js';
