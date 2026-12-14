import { z } from '@hono/zod-openapi';
import type { AttachmentInfo as StoredAttachment, LogEntry, TicketMeta, TicketView } from '@kanban-agents/core';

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
    hold: z.object({ by: z.string(), at: date }).nullable(),
    pendingMove: z.object({
        to: z.string(),
        at: date,
        author: z.string().optional(),
        comment: z.string().optional(),
        assignees: z.array(z.string()).optional(),
        take: z.boolean().optional(),
        delayMinutes: z.number().optional(),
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
    queued: z.boolean(),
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
    scope: z.object({ ticket: z.string(), run: z.string() }).nullable(),
    createdBy: z.string().nullable(),
    createdAt: date,
    expiresAt: date.nullable(),
    revokedAt: date.nullable(),
}).openapi('Token');

/** Only returned when a token is created. */
export const NewTokenSchema = TokenSchema.extend({ token: z.string() }).openapi('NewToken');

export const ConfigVersionSchema = z.object({
    version: z.int(),
    config: z.unknown(),
    appliedBy: z.string(),
    appliedAt: date,
}).openapi('ConfigVersion');

export const ArchivedSchema = z.object({ id: z.string(), updatedAt: date, archivedAt: date.nullable() }).openapi('Archived');

export const CallerSchema = z.object({
    name: z.string(),
    role: z.enum(['human', 'dispatcher', 'agent']),
    scope: z.object({ ticket: z.string(), run: z.string() }).nullable(),
}).openapi('Caller');

/** The ticket without its markdown or visit counts, and what the rules say about it. */
export function summary({ ticket, column, blocked, looping }: TicketView<TicketMeta>): z.infer<typeof TicketSummarySchema> {
    const { visits: _visits, ...meta } = ticket;
    // single tickets come with their markdown, lists without
    const { content: _content, ...shown } = meta as typeof meta & { content?: string };

    return { ...shown, column, blocked, looping, archived: ticket.archivedAt !== null };
}

export function details(view: TicketView, attachments: StoredAttachment[], log: LogEntry[]): z.infer<typeof TicketDetailsSchema> {
    return {
        ...summary(view),
        visits: view.visits,
        attachments,
        blockedBy: view.blockers,
        edges: view.edges,
        full: view.fullEdges,
        log,
    };
}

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
