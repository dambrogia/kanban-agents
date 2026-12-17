import type { Level } from './config.js';
import type { Activity, LogEntry, LogRecord } from './log.js';
import type { Run, RunStore } from './run.js';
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
    /**
     * A read-only transaction for a long read, such as an export, that doesn't hold up the transactions of this
     * process while it runs. It sees one consistent state throughout.
     */
    longRead<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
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

/** Who calls: the owner, a dispatcher, or an agent in one run. */
export type Role = 'human' | 'dispatcher' | 'agent';

/**
 * An agent token works on one ticket, in one run: the hold that started at holdAt. Its entries in the log say
 * which agent and which run, so they come from here and not from the caller. run is the run's UUID.
 */
export type TokenScope = { ticket: string; agent: string; run: string; holdAt: string };

/** A token without its secret, which only exists as a hash. */
export type TokenRecord = {
    id: string;
    /** The author of everything done with it, such as human, dispatch-dev or builder. */
    name: string;
    role: Role;
    scope: TokenScope | null;
    /** The boards a dispatcher may work on. Null: every board. */
    boards: string[] | null;
    createdBy: string | null;
    createdAt: string;
    expiresAt: string | null;
    revokedAt: string | null;
    /** When it last called the server. Kept for dispatchers, which are expected to call regularly, and written at most once a minute. */
    lastSeenAt: string | null;
};

/** The board config, as applied to the store. */
export type ConfigVersion = { version: number; config: unknown; appliedBy: string; appliedAt: string };

export interface TokenStore {
    insert(token: TokenRecord, secretHash: string): Promise<void>;
    /** Revoked and expired ones too: the caller decides. */
    bySecret(secretHash: string): Promise<TokenRecord | undefined>;
    byId(id: string): Promise<TokenRecord | undefined>;
    /** Deletes agent tokens that were revoked or expired before this time. Returns how many. */
    prune(before: string): Promise<number>;
    /** Newest first. */
    list(): Promise<TokenRecord[]>;
    /** Returns false if there was no such token that wasn't revoked yet. */
    revoke(id: string, at: string): Promise<boolean>;
    /** Revokes the agent tokens of a ticket, such as when its run ends. Returns how many. */
    revokeForTicket(ticket: string, at: string): Promise<number>;
    seen(id: string, at: string): Promise<void>;
}

/** Something to tell people, such as a ticket that waits on the owner. */
export type Notification = {
    /** The same key is sent at most once an hour, so repeats don't flood anyone. */
    key: string;
    level: Level;
    message: string;
    ticket?: string | undefined;
};

/** A notification waiting to be sent to every sink that takes its level. */
export type OutboxEntry = Notification & {
    id: number;
    createdAt: string;
    /** The sinks it reached. */
    delivered: string[];
    /** The sinks that refused it for good, such as for a message they don't take. */
    failed: string[];
    /** Added with once: kept longer, so it isn't sent again while its cause lasts. */
    once: boolean;
    attempts: number;
    nextAttemptAt: string;
    lastError: string | null;
    /** Set once it reached every sink, or was given up on. */
    doneAt: string | null;
};

export interface OutboxStore {
    /**
     * Adds it, unless one with the same key was added in the hour before at, or ever, with once. Returns whether it
     * was added.
     */
    add(notification: Notification, at: string, options?: { once?: boolean }): Promise<boolean>;
    /**
     * Takes the entries not done whose next attempt is due, oldest first, and moves their next attempt to leaseUntil,
     * so another process doesn't send them too while this one does. Must run in a writing transaction.
     */
    claim(at: string, limit: number, leaseUntil: string): Promise<OutboxEntry[]>;
    /** Records an attempt: the sinks it reached or that refused it so far, and when to try the rest, or that it is done. */
    attempted(id: number, update: { delivered: string[]; failed: string[]; error: string | null; nextAttemptAt: string; done: boolean }, at: string): Promise<void>;
    /** Newest first. */
    list(limit: number): Promise<OutboxEntry[]>;
    /** How many entries with a key starting with prefix were added since. */
    count(prefix: string, since: string): Promise<number>;
    /** Deletes done entries from before this time, and done once entries from before onceBefore. */
    prune(before: string, onceBefore: string): Promise<number>;
}

/**
 * Work that one process at a time does, such as the server's workers. A lease is held until it runs out or its
 * holder gives it up, so another process takes over after one stops.
 */
export interface LeaseStore {
    /** Takes or extends the lease until then, if it is free, has run out at at, or is this holder's. Returns whether this holder has it. */
    take(name: string, holder: string, at: string, until: string): Promise<boolean>;
    /** Gives it up, if this holder has it. */
    release(name: string, holder: string): Promise<void>;
}

export interface ConfigStore {
    current(): Promise<ConfigVersion | undefined>;
    add(config: unknown, appliedBy: string, appliedAt: string): Promise<ConfigVersion>;
}

/** A token as it is stored, with the hash of its secret: only for an export and its import. */
export type StoredToken = TokenRecord & { secretHash: string };

/** A log record as it is stored, with its ticket and board. */
export type StoredLog = { ticket: string; board: string; entry: LogEntry; activity: Activity | null };

/** What an export reads and an import writes, besides tickets and their attachments. */
export interface ExportStore {
    /** No ticket, board counter or config: what an import needs. */
    empty(): Promise<boolean>;
    /** Every config that was applied, oldest first. */
    configs(): Promise<ConfigVersion[]>;
    /** Adds a config with its version, as it was. */
    putConfig(config: ConfigVersion): Promise<void>;
    /** The last ticket number of each prefix. */
    counters(): Promise<Record<string, number>>;
    putCounter(prefix: string, last: number): Promise<void>;
    /** Every token, oldest first. */
    tokens(): Promise<StoredToken[]>;
    /** Every ticket, archived ones too. */
    ticketIds(): Promise<string[]>;
    /** Every run with its models, after this one in the order of (startedAt, id). */
    runs(after: { startedAt: string; id: string } | undefined, limit: number): Promise<Run[]>;
    putRuns(runs: Run[]): Promise<void>;
    /** Every ticket's log, in the order it was written: at most limit records after seq. */
    log(after: number, limit: number): Promise<(StoredLog & { seq: number })[]>;
    /** Appends these records, in this order. */
    putLog(log: StoredLog[]): Promise<void>;
}

export interface Tx {
    tokens: TokenStore;
    /** What an export reads and an import writes. */
    exports: ExportStore;
    configs: ConfigStore;
    /** Written in the same transaction as the change it is about, so a notification never goes out for a change that failed. */
    outbox: OutboxStore;
    leases: LeaseStore;
    /** Written in the same transaction as the hold, commit or abort they are about. */
    runs: RunStore;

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
