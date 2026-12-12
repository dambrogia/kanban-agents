import * as fs from 'node:fs';
import { z } from 'zod';
import { ignoreMissing, writeAtomic } from '#src/service/file-structure';

const date = z.iso.datetime();
const text = z.string().trim().min(1);

/** Only these characters, so the search index never has to escape anything. */
export const keyword = z.string().trim().toLowerCase()
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'must be letters, digits and dashes, such as sign-up');

/** Tag names and values. No separators, so name:value on the command line can't be misread. */
export const TAG_PART = /^[A-Za-z0-9_-]+$/;
const tagPart = z.string().regex(TAG_PART, 'must be letters, digits, dashes and underscores');

const blocker = z.strictObject({
    /** Missing when the ticket waits on something that isn't a ticket. The reason says what. */
    ticket: z.string().optional(),
    reason: text.optional(),
    at: date,
}).refine((blocker) => blocker.ticket ?? blocker.reason, 'needs a ticket or a reason');

const ticketMeta = z.strictObject({
    id: z.string(),
    title: text,
    status: z.string(),
    /** Ascending: 1 comes first. */
    priority: z.int().min(1),
    /** One value per name. Changed one at a time, so agents never overwrite each other's tags. */
    tags: z.record(tagPart, tagPart),
    /** For finding the ticket. Tickets from before this field existed don't have it. */
    keywords: z.array(keyword).transform((keywords) => [...new Set(keywords)]).default([]),
    /** Who to give the ticket to in its current status. The board doesn't interpret these. */
    assignees: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/, 'must be lowercase letters, digits and dashes')),
    /** Set while someone works on it in its current status, which keeps it out of the queue. */
    takenAt: date.nullable(),
    /** Keeps the ticket out of the queue until then. Tickets from before this field existed don't have it. */
    waitUntil: date.nullable().default(null),
    blockedBy: z.array(blocker),
    /** Someone runs work on the ticket that isn't finished yet, such as a dispatcher merging it. Moves wait for them. */
    hold: z.strictObject({ by: text, at: date }).nullable().default(null),
    /** The move made while held. Applied by commit, discarded by abort. */
    pendingMove: z.strictObject({
        to: z.string(),
        at: date,
        author: z.string().optional(),
        comment: z.string().optional(),
        assignees: z.array(z.string()).optional(),
        take: z.boolean().optional(),
        delayMinutes: z.number().optional(),
    }).nullable().default(null),
    createdAt: date,
    updatedAt: date,
});

export type Blocker = z.infer<typeof blocker>;
export type TicketMeta = z.infer<typeof ticketMeta>;

export function minutesFromNow(minutes: number | undefined): string | null {
    return minutes ? new Date(Date.now() + minutes * 60_000).toISOString() : null;
}

/** Returns undefined when there is no such ticket. */
export function readMeta(file: string): TicketMeta | undefined {
    const contents = ignoreMissing(() => fs.readFileSync(file, 'utf8'));

    if (contents === undefined) {
        return undefined;
    }

    try {
        return ticketMeta.parse(JSON.parse(contents));
    } catch (error) {
        throw invalid(`Invalid ticket meta ${file}`, error);
    }
}

export function writeMeta(file: string, meta: TicketMeta): void {
    writeAtomic(file, JSON.stringify(validateMeta(meta), null, 4) + '\n');
}

/** Fields with a default may be left out, as in tickets from before they existed. */
export function validateMeta(meta: z.input<typeof ticketMeta>): TicketMeta {
    try {
        return ticketMeta.parse(meta);
    } catch (error) {
        throw invalid(`Invalid ticket ${meta.id}`, error);
    }
}

function invalid(prefix: string, error: unknown): Error {
    const message = error instanceof z.ZodError ? z.prettifyError(error) : String(error);
    return new Error(`${prefix}:\n${message}`, { cause: error });
}
