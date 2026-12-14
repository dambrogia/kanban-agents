import type { Activity, LogEntry, LogRecord } from './log.js';
import type { SearchOptions, SearchQuery, SearchResult } from './search.js';
import type { Ticket, TicketMeta } from './ticket.js';

/**
 * Where tickets are kept. Implemented by @kanban-agents/store for sqlite and postgres.
 * Every operation of Kanban runs in one transaction: it reads, checks with the rules, and writes.
 *
 * Writing transactions must run one at a time, against every other writing transaction on the same store,
 * from their first read to their commit. Several rules span tickets: the WIP limit, maxTaken across boards,
 * and that blockers never form a loop. A version check on one ticket can't protect those, so the store has to.
 * sqlite does it with BEGIN IMMEDIATE, postgres with a transaction-level advisory lock.
 * Read-only transactions only need to see one consistent state.
 */
export interface Storage {
    transaction<T>(work: (tx: Tx) => Promise<T>, options?: { readonly?: boolean }): Promise<T>;
    close(): Promise<void>;
}

export type TicketFilter = {
    /** Board IDs. */
    boards?: string[] | undefined;
    ids?: string[] | undefined;
    /** True for only archived tickets, false for only the others. Both when left out. */
    archived?: boolean | undefined;
};

export type ActivityOptions = { since?: Date | undefined; last?: number | undefined };

export type AttachmentInfo = {
    /** May include subfolders, such as reviews/1.md. */
    name: string;
    bytes: number;
    sha256: string;
    /** UTF-8 text, which search reads too. */
    isText: boolean;
    updatedAt: string;
};

export interface Tx {
    /** With its markdown. */
    ticket(id: string): Promise<Ticket | undefined>;
    /** Without their markdown, which lists and the rules don't need. */
    tickets(filter: TicketFilter): Promise<TicketMeta[]>;
    /** The next ticket number for a prefix. Counted, so numbers are never reused. */
    nextNumber(prefix: string): Promise<number>;
    insert(ticket: Ticket, log: LogRecord[]): Promise<void>;
    /** Stores the ticket as version expectedVersion + 1. Throws a ConflictError if the stored version isn't expectedVersion. */
    update(ticket: Ticket, expectedVersion: number, log: LogRecord[]): Promise<Ticket>;
    /** Oldest first. */
    log(ticket: string): Promise<LogEntry[]>;
    /** Oldest first. With last, only that many of the newest. */
    activity(board: string, options: ActivityOptions): Promise<Activity[]>;
    search(query: SearchQuery, options: SearchOptions): Promise<SearchResult>;
    attachments(ticket: string): Promise<AttachmentInfo[]>;
    attachment(ticket: string, name: string): Promise<{ info: AttachmentInfo; bytes: Uint8Array } | undefined>;
    putAttachment(ticket: string, name: string, bytes: Uint8Array, at: string): Promise<AttachmentInfo>;
    /** Returns false if there was none. */
    deleteAttachment(ticket: string, name: string): Promise<boolean>;
}
