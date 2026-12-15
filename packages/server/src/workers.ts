import { createHash, randomUUID } from 'node:crypto';
import type { KanbanConfig, OutboxEntry } from '@kanban-agents/core';
import { createSinks, SinkError, type Sink, type SinkOptions } from '@kanban-agents/notify';
import type { Context } from './app.js';
import { NoConfigError } from './errors.js';

/** Sends at most this many outbox entries per pass. */
const BATCH = 50;
/** While one process sends an entry, others leave it alone for this long. */
const LEASE_MS = 5 * 60_000;
/** Retries back off from 1 minute, doubling, to at most an hour between tries. */
const MAX_RETRY_MS = 3_600_000;
/** A notification that hasn't reached every sink after a day is given up on. */
const GIVE_UP_MS = 24 * 3_600_000;
/** Done outbox entries, and revoked or expired agent tokens, are kept this long. */
const KEEP_MS = 7 * 24 * 3_600_000;
/**
 * Done entries of once notifications, such as a stale ticket, are kept this long, so they aren't sent again while
 * their cause lasts. One that lasts longer is sent again, as a reminder.
 */
const KEEP_ONCE_MS = 90 * 24 * 3_600_000;
/**
 * Only the process with the workers lease runs them, so several servers on one postgres don't each watch and send.
 * It is renewed before each step. One that stops without giving it up is replaced once it runs out.
 */
const WORKERS_LEASE = 'workers';
const WORKERS_LEASE_MS = 5 * 60_000;
/** A dispatcher token that expires within this time is reported, once. */
const EXPIRY_WARNING_MS = 3 * 24 * 3_600_000;

/**
 * The server's own work, every minute: send the outbox to the sinks, report stale tickets, dispatchers that stopped
 * calling in and dispatcher tokens that expire, archive finished tickets, and prune what is old. One pass at a time.
 * Each step runs on its own, so one that fails doesn't stop the others. With several servers on one database, only
 * the one with the workers lease runs them.
 *
 * Delivery is at least once: a process that stops between sending and recording it sends again after the lease.
 * The time a pass is given is used for delivery and the dispatcher checks. Stale tickets and archiving go by the clock.
 */
export class Workers {
    private timer: NodeJS.Timeout | undefined;
    private running: Promise<void> | undefined;
    private sinks: { config: KanbanConfig; sinks: Sink[] } | undefined;
    private lastArchive = 0;
    /** Silence counts from here at the earliest: while this server was down, no dispatcher could call. */
    private readonly startedAt = Date.now();
    /** Who holds the workers lease, when this process does. */
    private readonly holder = randomUUID();

    constructor(private readonly context: Context, private readonly env: NodeJS.ProcessEnv = process.env, private readonly sinkOptions: SinkOptions = {}) {}

    start(intervalMs = 60_000): void {
        this.timer = setInterval(() => void this.run(), intervalMs);
        this.timer.unref();
    }

    /** Waits for a pass that is running, and gives up the lease, so another server takes over at once. */
    async stop(): Promise<void> {
        clearInterval(this.timer);
        await this.running;
        await this.context.storage.transaction((tx) => tx.leases.release(WORKERS_LEASE, this.holder)).catch(() => {});
    }

    /** One pass. A pass that is still running is waited for instead of starting another. */
    run(now = new Date()): Promise<void> {
        this.running ??= this.pass(now).finally(() => { this.running = undefined; });
        return this.running;
    }

    private async pass(now: Date): Promise<void> {
        let config: KanbanConfig;

        try {
            config = (await this.context.current()).config;
        } catch (error) {
            // no config applied yet: nothing to watch, and nowhere to send
            if (error instanceof NoConfigError) {
                return;
            }

            console.error('kanban-server workers:', error);
            return;
        }

        const steps: [string, () => Promise<void>][] = [
            // delivery first: it shouldn't wait for, or be stopped by, the others
            ['deliver', () => this.deliver(config, now)],
            ['stale tickets', () => this.watchStale(now)],
            ['dispatchers', () => this.watchDispatchers(config, now)],
            ['archive', () => this.archive(config, now)],
            // and what the watches just found, so it doesn't wait for the next pass
            ['deliver', () => this.deliver(config, now)],
            ['prune', () => this.prune(now)],
        ];

        for (const [name, work] of steps) {
            if (! await this.lease()) {
                return;
            }

            try {
                await work();
            } catch (error) {
                console.error(`kanban-server workers, ${name}:`, error);
            }
        }
    }

    /** Takes or renews the workers lease. False if another process has it, or it can't be taken now. */
    private async lease(): Promise<boolean> {
        // by the clock, not the pass's time, which tests move ahead
        const at = new Date();

        try {
            return await this.context.storage.transaction((tx) =>
                tx.leases.take(WORKERS_LEASE, this.holder, at.toISOString(), new Date(at.getTime() + WORKERS_LEASE_MS).toISOString()));
        } catch (error) {
            console.error('kanban-server workers, lease:', error);
            return false;
        }
    }

    /** Each stale ticket once, until it changes again. */
    private async watchStale(now: Date): Promise<void> {
        const kanban = await this.context.current();

        for (const board of kanban.boards()) {
            for (const { ticket, idleMinutes } of await kanban.stale(board.id)) {
                await this.context.storage.transaction((tx) => tx.outbox.add({
                    key: `stale:${ticket.id}:${ticket.updatedAt}:${ticket.takenAt ?? ''}`,
                    level: 'warn',
                    message: `${ticket.id} "${ticket.title}" has had no activity for ${Math.floor(idleMinutes)} minutes in ${ticket.status}`
                        + (ticket.takenAt === null ? '' : ', while taken: its agent may have died'),
                    ticket: ticket.id,
                }, now.toISOString(), { once: true }));
            }
        }
    }

    /**
     * Dispatchers that stopped calling for dispatcherSilentMinutes, once until they call again, counted from this
     * server's start at the earliest. Dispatcher tokens that expire soon, or expired while in use: a dispatcher
     * without a valid token stops, and can't report it.
     */
    private async watchDispatchers(config: KanbanConfig, now: Date): Promise<void> {
        const silentFor = config.watch.dispatcherSilentMinutes * 60_000;
        const at = now.toISOString();

        await this.context.storage.transaction(async (tx) => {
            for (const token of await tx.tokens.list()) {
                if (token.role !== 'dispatcher' || token.revokedAt !== null || token.lastSeenAt === null) {
                    continue;
                }

                const expiresAt = token.expiresAt === null ? Infinity : Date.parse(token.expiresAt);

                if (expiresAt <= now.getTime()) {
                    await tx.outbox.add({
                        key: `expired:${token.id}`,
                        level: 'critical',
                        message: `Dispatcher ${token.name}'s token expired at ${token.expiresAt}, so it can't work. Create a new one with kanban token create`,
                    }, at, { once: true });
                    continue;
                }

                if (expiresAt - now.getTime() <= EXPIRY_WARNING_MS) {
                    await tx.outbox.add({
                        key: `expiring:${token.id}`,
                        level: 'warn',
                        message: `Dispatcher ${token.name}'s token expires at ${token.expiresAt}. Create a new one before then with kanban token create`,
                    }, at, { once: true });
                }

                const quietSince = Math.max(Date.parse(token.lastSeenAt), this.startedAt);

                if (now.getTime() - quietSince >= silentFor) {
                    await tx.outbox.add({
                        key: `silent:${token.id}:${token.lastSeenAt}`,
                        level: 'critical',
                        message: `Dispatcher ${token.name} hasn't called the server since ${token.lastSeenAt}. It may have stopped`,
                    }, at, { once: true });
                }
            }
        });
    }

    /** Once a day, if the config sets archiveDays. A failed archive is tried again next pass. */
    private async archive(config: KanbanConfig, now: Date): Promise<void> {
        const days = config.watch.archiveDays;

        if (days === undefined || now.getTime() - this.lastArchive < 24 * 3_600_000) {
            return;
        }

        await (await this.context.current()).archive(undefined, days);
        this.lastArchive = now.getTime();
    }

    /**
     * Sends what is due to every sink that takes its level and hasn't got it yet, to all of them at once. A sink that
     * fails is tried again later, one that refuses it for good isn't, and the others aren't sent twice.
     */
    private async deliver(config: KanbanConfig, now: Date): Promise<void> {
        const sinks = this.sinksFor(config);
        const lease = new Date(now.getTime() + LEASE_MS).toISOString();
        const due = await this.context.storage.transaction((tx) => tx.outbox.claim(now.toISOString(), BATCH, lease));

        for (const entry of due) {
            const targets = sinks.filter((sink) => sink.levels.includes(entry.level)
                && ! entry.delivered.includes(sink.name) && ! entry.failed.includes(sink.name));
            const results = await Promise.allSettled(targets.map((sink) =>
                sink.send({ key: entry.key, level: entry.level, message: entry.message, ticket: entry.ticket, at: entry.createdAt })));

            const delivered = [...entry.delivered];
            const failed = [...entry.failed];
            const errors: string[] = [];
            let waitMs = retryDelay(entry);

            results.forEach((result, index) => {
                const sink = targets[index]!;

                if (result.status === 'fulfilled') {
                    delivered.push(sink.name);
                    return;
                }

                const error = result.reason;
                errors.push(`${sink.name}: ${error instanceof Error ? error.message : String(error)}`);

                if (error instanceof SinkError && error.permanent) {
                    failed.push(sink.name);
                } else if (error instanceof SinkError && error.retryAfterMs !== undefined) {
                    waitMs = Math.max(waitMs, error.retryAfterMs);
                }
            });

            const pending = sinks.some((sink) => sink.levels.includes(entry.level) && ! delivered.includes(sink.name) && ! failed.includes(sink.name));
            const givenUp = pending && now.getTime() - Date.parse(entry.createdAt) >= GIVE_UP_MS;

            if (givenUp || (errors.length > 0 && ! pending)) {
                console.error(`kanban-server: notification ${entry.id} (${entry.key}) didn't reach every sink: ${errors.join('; ')}`);
            }

            await this.context.storage.transaction((tx) => tx.outbox.attempted(entry.id, {
                delivered,
                failed,
                // a sink's own words, such as a command's stderr, which may hold a NUL that postgres can't store
                error: errors.length === 0 ? null : errors.join('; ').replaceAll('\0', ''),
                nextAttemptAt: new Date(now.getTime() + waitMs).toISOString(),
                done: ! pending || givenUp,
            }, now.toISOString()));
        }
    }

    private async prune(now: Date): Promise<void> {
        const before = new Date(now.getTime() - KEEP_MS).toISOString();
        const onceBefore = new Date(now.getTime() - KEEP_ONCE_MS).toISOString();

        await this.context.storage.transaction(async (tx) => {
            await tx.outbox.prune(before, onceBefore);
            await tx.tokens.prune(before);
        });
    }

    /** Built again only when the config changes. */
    private sinksFor(config: KanbanConfig): Sink[] {
        if (this.sinks?.config !== config) {
            this.sinks = { config, sinks: createSinks(config.notify, this.env, this.sinkOptions) };
        }

        return this.sinks.sinks;
    }
}

function retryDelay(entry: OutboxEntry): number {
    return Math.min(MAX_RETRY_MS, 60_000 * 2 ** entry.attempts);
}

/** A key for a message that names none: the same message from the same sender counts as the same notification. */
export function messageKey(sender: string, message: string): string {
    return `event:${sender}:${createHash('sha256').update(message).digest('hex').slice(0, 16)}`;
}
