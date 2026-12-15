import { createHash } from 'node:crypto';
import type { KanbanConfig, OutboxEntry } from '@kanban-agents/core';
import { createSinks, type Sink } from '@kanban-agents/notify';
import type { Context } from './app.js';

/** Sends at most this many outbox entries per pass. */
const BATCH = 50;
/** Retries back off from 1 minute, doubling, to at most an hour between tries. */
const MAX_RETRY_MS = 3_600_000;
/** A notification that hasn't reached every sink after a day is given up on. */
const GIVE_UP_MS = 24 * 3_600_000;
/** Done outbox entries, and revoked or expired agent tokens, are kept this long. */
const KEEP_MS = 7 * 24 * 3_600_000;

/**
 * The server's own work, every minute: send the outbox to the sinks, report stale tickets and dispatchers that
 * stopped calling in, archive finished tickets, and prune what is old. One pass at a time.
 */
export class Workers {
    private timer: NodeJS.Timeout | undefined;
    private running: Promise<void> | undefined;
    private sinks: { config: KanbanConfig; sinks: Sink[] } | undefined;
    private lastArchive = 0;

    constructor(private readonly context: Context, private readonly env: NodeJS.ProcessEnv = process.env) {}

    start(intervalMs = 60_000): void {
        this.timer = setInterval(() => void this.run().catch((error) => console.error('kanban-server workers:', error)), intervalMs);
        this.timer.unref();
    }

    async stop(): Promise<void> {
        clearInterval(this.timer);
        await this.running;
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
        } catch {
            // no config applied yet: nothing to watch, and nowhere to send
            return;
        }

        await this.watchStale(now);
        await this.watchDispatchers(config, now);
        await this.archive(config, now);
        await this.deliver(config, now);
        await this.prune(now);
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

    /** A dispatcher that called before but hasn't for dispatcherSilentMinutes, once until it calls again. */
    private async watchDispatchers(config: KanbanConfig, now: Date): Promise<void> {
        const silentBefore = now.getTime() - config.watch.dispatcherSilentMinutes * 60_000;

        await this.context.storage.transaction(async (tx) => {
            for (const token of await tx.tokens.list()) {
                const active = token.role === 'dispatcher' && token.revokedAt === null
                    && (token.expiresAt === null || Date.parse(token.expiresAt) > now.getTime());

                if (active && token.lastSeenAt !== null && Date.parse(token.lastSeenAt) < silentBefore) {
                    await tx.outbox.add({
                        key: `silent:${token.id}:${token.lastSeenAt}`,
                        level: 'critical',
                        message: `Dispatcher ${token.name} hasn't called the server since ${token.lastSeenAt}. It may have stopped`,
                    }, now.toISOString(), { once: true });
                }
            }
        });
    }

    /** Once a day, if the config sets archiveDays. */
    private async archive(config: KanbanConfig, now: Date): Promise<void> {
        const days = config.watch.archiveDays;

        if (days === undefined || now.getTime() - this.lastArchive < 24 * 3_600_000) {
            return;
        }

        this.lastArchive = now.getTime();
        await (await this.context.current()).archive(undefined, days);
    }

    /**
     * Sends what is due to every sink that takes its level and hasn't got it yet. A sink that fails is tried again
     * later, the others aren't sent twice.
     */
    private async deliver(config: KanbanConfig, now: Date): Promise<void> {
        const sinks = this.sinksFor(config);
        const due = await this.context.storage.transaction((tx) => tx.outbox.due(now.toISOString(), BATCH));

        for (const entry of due) {
            const targets = sinks.filter((sink) => sink.levels.includes(entry.level) && ! entry.delivered.includes(sink.name));
            const delivered = [...entry.delivered];
            const errors: string[] = [];

            for (const sink of targets) {
                try {
                    await sink.send({ key: entry.key, level: entry.level, message: entry.message, ticket: entry.ticket, at: entry.createdAt });
                    delivered.push(sink.name);
                } catch (error) {
                    errors.push(`${sink.name}: ${error instanceof Error ? error.message : String(error)}`);
                }
            }

            const givenUp = errors.length > 0 && now.getTime() - Date.parse(entry.createdAt) >= GIVE_UP_MS;

            if (givenUp) {
                console.error(`kanban-server: gave up on notification ${entry.id} (${entry.key}) after a day: ${errors.join('; ')}`);
            }

            await this.context.storage.transaction((tx) => tx.outbox.attempted(entry.id, {
                delivered,
                error: errors.length === 0 ? null : errors.join('; '),
                nextAttemptAt: new Date(now.getTime() + retryDelay(entry)).toISOString(),
                done: errors.length === 0 || givenUp,
            }, now.toISOString()));
        }
    }

    private async prune(now: Date): Promise<void> {
        const before = new Date(now.getTime() - KEEP_MS).toISOString();

        await this.context.storage.transaction(async (tx) => {
            await tx.outbox.prune(before);
            await tx.tokens.prune(before);
        });
    }

    /** Built again only when the config changes. */
    private sinksFor(config: KanbanConfig): Sink[] {
        if (this.sinks?.config !== config) {
            this.sinks = { config, sinks: createSinks(config.notify, this.env) };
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
