import { z } from 'zod';
import { InvalidError } from './errors.js';

const date = z.iso.datetime();
const text = z.string().trim().min(1);

export const MAX_TITLE = 200;
export const MAX_TAGS = 50;
export const MAX_ASSIGNEES = 20;
/** For a tag name, a tag value or an assignee. */
export const MAX_NAME = 64;

/** Tag names and values. No separators, so name:value on the command line can't be misread. */
export const TAG_PART = /^[A-Za-z0-9_-]+$/;
const tagPart = z.string().max(MAX_NAME).regex(TAG_PART, 'must be letters, digits, dashes and underscores');

/** Assignee names. */
export const ASSIGNEE = /^[a-z][a-z0-9-]*$/;

const blocker = z.strictObject({
    /** Missing when the ticket waits on something that isn't a ticket. The reason says what. */
    ticket: z.string().optional(),
    reason: text.optional(),
    at: date,
}).refine((blocker) => blocker.ticket ?? blocker.reason, 'needs a ticket or a reason');

const pendingMove = z.strictObject({
    to: z.string(),
    at: date,
    author: z.string().optional(),
    comment: z.string().optional(),
    assignees: z.array(z.string()).optional(),
    take: z.boolean().optional(),
    delayMinutes: z.number().optional(),
    /** Recorded by the owner, so applying it doesn't tell the owner. */
    owner: z.boolean().optional(),
});

export const ticketSchema = z.strictObject({
    id: z.string(),
    /** The board's ID. */
    board: z.string(),
    title: text.max(MAX_TITLE),
    status: z.string(),
    /** Ascending: 1 comes first. */
    priority: z.int().min(1),
    /** One value per name. Changed one at a time, so agents never overwrite each other's tags. */
    tags: z.record(tagPart, tagPart).refine((tags) => Object.keys(tags).length <= MAX_TAGS, `at most ${MAX_TAGS} tags`),
    /** Who to give the ticket to in its current status. The board doesn't interpret these. */
    assignees: z.array(z.string().max(MAX_NAME).regex(ASSIGNEE, 'must be lowercase letters, digits and dashes')).max(MAX_ASSIGNEES),
    /** Set while someone works on it in its current status, which keeps it out of the queue. */
    takenAt: date.nullable(),
    /** Keeps the ticket out of the queue until then. */
    waitUntil: date.nullable(),
    blockedBy: z.array(blocker),
    /** Someone runs work on the ticket that isn't finished yet, such as a dispatcher merging it. Moves wait for them. */
    /** token is the ID of the dispatcher's token that holds it, so only that dispatcher ends the run. run is the run's UUID. */
    hold: z.strictObject({ by: text, at: date, token: z.string().optional(), run: z.string().optional() }).nullable(),
    /** The move made while held. Applied by commit, discarded by abort. */
    pendingMove: pendingMove.nullable(),
    /** How many times the ticket entered each status. */
    visits: z.record(z.string(), z.int().positive()),
    /** The ticket's markdown. */
    content: z.string(),
    /** Raised by one on every write, so a write based on an older read fails. */
    version: z.int().positive(),
    /** Who created it. */
    createdBy: z.string().nullable(),
    /** The ID of the token that created it. An agent may change the tickets its own token created. */
    createdByToken: z.string().nullable(),
    createdAt: date,
    updatedAt: date,
    /** Set once a finished ticket is archived. It can't change after that. */
    archivedAt: date.nullable(),
});

export type Blocker = z.infer<typeof blocker>;
export type PendingMove = z.infer<typeof pendingMove>;
export type Ticket = z.infer<typeof ticketSchema>;
/** A ticket without its markdown, as lists and the rules have it. */
export type TicketMeta = Omit<Ticket, 'content'>;

export function validateTicket(ticket: Ticket): Ticket {
    const result = ticketSchema.safeParse(ticket);

    if (! result.success) {
        throw new InvalidError(`Invalid ticket ${ticket.id || 'data'}:\n${z.prettifyError(result.error)}`, { cause: result.error });
    }

    return result.data;
}

/** The 12 in DEV-12. Numbers only go up, so a lower one is an older ticket. */
export function numberOf(id: string): number {
    return Number(id.slice(id.lastIndexOf('-') + 1));
}

export function minutesFromNow(minutes: number | undefined): string | null {
    return minutes ? new Date(Date.now() + minutes * 60_000).toISOString() : null;
}
