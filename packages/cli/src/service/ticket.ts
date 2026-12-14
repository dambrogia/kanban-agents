import * as fs from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { Board } from '#src/service/board';
import { appendActivity } from '#src/service/activity';
import { BlockedError, ConflictError, MoveError, NotFoundError, WipLimitError } from '#src/service/errors';
import { ignoreMissing, isLink, writeAtomic } from '#src/service/file-structure';
import { withLock } from '#src/service/lock';
import { indexTicket } from '#src/service/search';
import { appendLog, checkLogEvent, readLog, type LogEntry, type LogEvent } from '#src/service/ticket-log';
import { minutesFromNow, readMeta, validateMeta, writeMeta, type Blocker, type TicketMeta } from '#src/service/ticket-meta';

export type TicketUpdate = {
    title?: string | undefined;
    priority?: number | undefined;
    assignees?: string[] | undefined;
    /** Keeps it out of the queue for this long from now. Zero ends the wait. */
    delayMinutes?: number | undefined;
    content?: string | undefined;
};

export type MoveOptions = {
    author?: string | undefined;
    comment?: string | undefined;
    /** Who works on it next. Cleared when left out, as the old ones were for the old status. */
    assignees?: string[] | undefined;
    /** Work in the new status starts right away, so keep the ticket out of the queue. */
    take?: boolean | undefined;
    /** Keeps it out of the queue for this long. The default comes from the new status. */
    delayMinutes?: number | undefined;
};

export type Attachment = { name: string; path: string; bytes: number; updatedAt: string };

export type BlockerState = Blocker & {
    /** Where the blocking ticket is now. Null if it isn't a ticket, or is gone. */
    status: string | null;
    /** False once the blocking ticket is in its end column. */
    blocking: boolean;
};

type Write = {
    changes?: Partial<TicketMeta>;
    content?: string | undefined;
    log?: LogEvent | LogEvent[];
};

export class Ticket {
    public readonly board: Board;
    private current: TicketMeta;
    private archivePath: string | undefined;

    constructor(board: Board, meta: TicketMeta, archivePath?: string) {
        this.board = board;
        this.current = meta;
        this.archivePath = archivePath;
    }

    /** As of when the ticket was loaded or last written by this instance. */
    get meta(): Readonly<TicketMeta> {
        return this.current;
    }

    get id(): string {
        return this.current.id;
    }

    /** The 12 in DEV-12. Numbers only go up, so a lower one is an older ticket. */
    get number(): number {
        return Number(this.id.slice(this.id.lastIndexOf('-') + 1));
    }

    get status(): string {
        return this.current.status;
    }

    /** The ticket's real folder, which stays put when the ticket moves, until it is archived. */
    get path(): string {
        return this.archivePath ?? this.board.files.ticket(this.args);
    }

    get archived(): boolean {
        return this.archivePath !== undefined;
    }

    get contentPath(): string {
        return this.board.files.content(this.path);
    }

    /** The folder for its attachments. Moves with the ticket when it is archived. */
    get attachmentsPath(): string {
        return this.board.files.attachments(this.path);
    }

    /** Its attachments by name, including ones in subfolders. */
    attachments(): Attachment[] {
        const dir = this.attachmentsPath;
        const names = ignoreMissing(() => fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })) ?? [];

        return names.sort().flatMap((name) => {
            const path = join(dir, name);
            const stat = fs.statSync(path);
            return stat.isFile() ? [{ name, path, bytes: stat.size, updatedAt: stat.mtime.toISOString() }] : [];
        });
    }

    private get args() {
        return { board: this.board.id, ticket: this.id };
    }

    content(): string {
        return fs.readFileSync(this.contentPath, 'utf8');
    }

    log(): LogEntry[] {
        return readLog(this.board.files.log(this.path));
    }

    /** How many times the ticket has entered its current status. High means it keeps bouncing back. */
    visits(): number {
        const moves = this.log().filter((entry) => entry.type === 'move');
        const created = moves[0]?.from ?? this.status;

        return [created, ...moves.map((move) => move.to)].filter((status) => status === this.status).length;
    }

    /** Whether it keeps coming back to its current status, going by the limit of that status. */
    isLooping(): boolean {
        const limit = this.board.status(this.status).loopingAfterVisits;

        return limit !== undefined && this.visits() >= limit;
    }

    /** Whether it is kept out of the queue until later. */
    isDelayed(): boolean {
        return Date.parse(this.current.waitUntil ?? '') > Date.now();
    }

    /** When the ticket was last active, or became available after a delay. */
    idleSince(): number {
        return Math.max(Date.parse(this.current.updatedAt), Date.parse(this.current.waitUntil ?? this.current.updatedAt));
    }

    /** The statuses this ticket can move to right now, with when to choose each. */
    edges(): Record<string, string> {
        const blocked = this.isBlocked();
        const full = this.fullEdges();

        return Object.fromEntries(
            Object.entries(this.board.status(this.status).edges)
                .filter(([to]) => (! blocked || this.board.isEnd(to)) && ! full.includes(to))
        );
    }

    /** The statuses this ticket could move to if the board wasn't at its WIP limit. */
    fullEdges(): string[] {
        const edges = Object.keys(this.board.status(this.status).edges).filter((to) => this.board.startsWork(this.status, to));

        if (edges.length === 0 || ! this.board.isFull() || this.board.neededByStartedWork().has(this.id)) {
            return [];
        }

        return edges;
    }

    blockers(): BlockerState[] {
        return this.current.blockedBy.map((blocker) => {
            const ticket = blocker.ticket === undefined ? undefined : this.board.findAnywhere(blocker.ticket);

            return {
                ...blocker,
                status: ticket?.status ?? null,
                blocking: ! ticket?.isFinished(),
            };
        });
    }

    isBlocked(): boolean {
        return this.blockers().some((blocker) => blocker.blocking);
    }

    isFinished(): boolean {
        return this.board.isEnd(this.status);
    }

    /**
     * Moves the ticket along an edge. While it is held, the move is only checked and recorded as
     * pendingMove, until whoever holds it commits or aborts.
     */
    move(to: string, options: MoveOptions = {}): void {
        if (options.delayMinutes && options.take) {
            throw new Error(`${this.id} can't be taken and delayed at the same time`);
        }

        if (options.delayMinutes && this.board.isEnd(to)) {
            throw new Error(`${this.id} can't be delayed in ${to}, because it is finished there`);
        }

        this.applyMove(to, options, false);
    }

    /** Ends the hold. A move made while it was held is applied now, and checked again first. */
    commit(author?: string): void {
        const pending = this.board.findActive(this.id)?.meta.pendingMove ?? null;

        if (pending === null) {
            this.write((latest) => ({
                changes: { hold: null },
                log: { type: 'commit', by: this.holder(latest), author },
            }), { anyStatus: true });
            return;
        }

        const { to, at, ...options } = pending;
        this.applyMove(to, { ...options, author: options.author ?? author }, true);
    }

    /** Ends the hold without applying a move made while held, and puts the ticket back in the queue. */
    abort(reason: string, author?: string): void {
        this.write((latest) => ({
            changes: { hold: null, pendingMove: null, takenAt: null },
            log: { type: 'abort', reason, discarded: latest.pendingMove?.to, by: this.holder(latest), author },
        }), { anyStatus: true });
    }

    /** Keeps the ticket out of the queue, and makes moves wait, until commit or abort. It has to be taken first. */
    hold(by: string): void {
        this.write((latest) => {
            if (latest.hold !== null) {
                throw new ConflictError(`${this.id} is already held by ${latest.hold.by} since ${latest.hold.at}`);
            }

            if (latest.takenAt === null) {
                throw new ConflictError(`${this.id} has to be taken before it can be held`);
            }

            return { changes: { hold: { by, at: new Date().toISOString() } }, log: { type: 'hold', by } };
        });
    }

    /** Shows that whoever works on the ticket is still alive, and restarts its stale clock. */
    heartbeat(author?: string): void {
        this.write((latest) => ({ log: { type: 'heartbeat', status: latest.status, author } }), { anyStatus: true });
    }

    private holder(latest: TicketMeta): string {
        if (latest.hold === null) {
            throw new ConflictError(`${this.id} is not held`);
        }

        return latest.hold.by;
    }

    private applyMove(to: string, options: MoveOptions, commit: boolean): void {
        const from = this.status;
        const write = () => this.writeMove(from, to, options, commit);

        if (this.board.wipLimit !== undefined && this.board.startsWork(from, to)) {
            withLock(this.board.files.wipLock(this.args), write);
        } else {
            write();
        }

        if (this.status !== from && this.isFinished() && ! this.board.isEnd(from)) {
            this.tellBlocked(options.comment);
        }
    }

    private writeMove(from: string, to: string, options: MoveOptions, commit: boolean): void {
        this.write((latest) => {
            if (! this.board.canMove(from, to)) {
                throw new MoveError(this.id, from, to, Object.keys(this.edges()));
            }

            // a blocked ticket can still be dropped
            if (this.isBlocked() && ! this.board.isEnd(to)) {
                throw new BlockedError(`${this.id} is blocked by ${describeBlockers(this.blockers())}`);
            }

            if (this.fullEdges().includes(to)) {
                throw new WipLimitError(
                    `${this.id} can't start yet: board ${this.board.id} is at its limit of ${this.board.wipLimit} unfinished tickets`
                );
            }

            const move = { type: 'move', from, to, author: options.author, comment: options.comment } as const;

            if (latest.hold !== null && ! commit) {
                return {
                    changes: { pendingMove: { ...options, to, at: new Date().toISOString() } },
                    log: { ...move, type: 'pending-move' },
                };
            }

            return {
                changes: {
                    status: to,
                    takenAt: options.take ? new Date().toISOString() : null,
                    waitUntil: options.take
                        ? null
                        : minutesFromNow(options.delayMinutes ?? this.board.status(to).delayMinutes),
                    assignees: options.assignees ?? [],
                    ...(commit ? { hold: null, pendingMove: null } : {}),
                },
                log: commit ? [{ type: 'commit', by: this.holder(latest), author: options.author }, move] : move,
            };
        });
    }

    update({ content, delayMinutes, ...fields }: TicketUpdate): void {
        const changes = Object.fromEntries(
            Object.entries({
                ...fields,
                waitUntil: delayMinutes === undefined ? undefined : minutesFromNow(delayMinutes),
            }).filter(([, value]) => value !== undefined)
        );

        this.write(() => ({ changes, content }));
    }

    /** Fails if the ticket already has a tag with this name, unless overwrite is set. */
    addTag(name: string, value: string, { overwrite = false } = {}): void {
        this.write((latest) => {
            if (! overwrite && Object.hasOwn(latest.tags, name)) {
                throw new ConflictError(`${this.id} already has the tag ${name}:${latest.tags[name]}. Use --overwrite to replace it`);
            }

            return { changes: { tags: { ...latest.tags, [name]: value } } };
        }, { anyStatus: true });
    }

    removeTag(name: string): void {
        this.write((latest) => {
            if (! Object.hasOwn(latest.tags, name)) {
                throw new NotFoundError(`${this.id} has no tag ${name}`);
            }

            const { [name]: _removed, ...tags } = latest.tags;
            return { changes: { tags } };
        }, { anyStatus: true });
    }

    /** Keywords it has already are kept once. */
    addKeywords(keywords: string[]): void {
        this.write((latest) => ({ changes: { keywords: [...latest.keywords, ...keywords] } }), { anyStatus: true });
    }

    /** Keywords it doesn't have are ignored. */
    removeKeywords(keywords: string[]): void {
        const removed = new Set(keywords.map((keyword) => keyword.trim().toLowerCase()));
        this.write((latest) => ({
            changes: { keywords: latest.keywords.filter((keyword) => ! removed.has(keyword)) },
        }), { anyStatus: true });
    }

    /** True if the ticket has every one of these tags, with the same value. */
    hasTags(tags: Record<string, string>): boolean {
        return Object.entries(tags).every(([name, value]) => Object.hasOwn(this.meta.tags, name) && this.meta.tags[name] === value);
    }

    comment(author: string, comment: string): void {
        this.write(() => ({ log: { type: 'comment', author, comment } }), { anyStatus: true });
    }

    /** Marks the ticket as being worked on. Fails if someone else got there first. */
    take(): void {
        this.write((latest) => {
            if (latest.takenAt !== null) {
                throw new ConflictError(`${this.id} was already taken at ${latest.takenAt}`);
            }

            if (this.isBlocked()) {
                throw new ConflictError(`${this.id} is blocked by ${describeBlockers(this.blockers())}`);
            }

            if (this.isDelayed()) {
                throw new ConflictError(`${this.id} has to wait until ${latest.waitUntil}`);
            }

            return { changes: { takenAt: new Date().toISOString() }, log: { type: 'take' } };
        });
    }

    /** Puts a taken ticket back in the queue, e.g. after its agent died. */
    release(author?: string): void {
        this.write((latest) => {
            if (latest.takenAt === null) {
                throw new Error(`${this.id} is not taken`);
            }

            if (latest.hold !== null) {
                throw new ConflictError(`${this.id} is held by ${latest.hold.by}. Use abort to end the hold`);
            }

            return { changes: { takenAt: null }, log: { type: 'release', author } };
        });
    }

    /** Without a ticket, the reason says what it waits on. Blocking by the same ticket again replaces the reason. */
    block(by: { ticket?: string | undefined; reason?: string | undefined }, author?: string): void {
        // two blocks at once could each look fine, but form a loop together
        withLock(this.board.files.blockLock(), () => {
            if (by.ticket !== undefined) {
                this.checkBlocker(by.ticket);
            }

            this.write((latest) => {
                if (this.isFinished()) {
                    throw new Error(`${this.id} is already ${latest.status}`);
                }

                const others = latest.blockedBy.filter(
                    (blocker) => blocker.ticket === undefined || blocker.ticket !== by.ticket
                );

                return {
                    changes: { blockedBy: [...others, { ...by, at: new Date().toISOString() }] },
                    log: { type: 'block', ...by, author },
                };
            }, { anyStatus: true });
        });
    }

    /** Without a ticket, removes the blockers that aren't tickets. */
    unblock(ticket?: string, author?: string): void {
        this.write((latest) => {
            const blockedBy = latest.blockedBy.filter((blocker) => blocker.ticket !== ticket);

            if (blockedBy.length === latest.blockedBy.length) {
                throw new NotFoundError(`${this.id} is not blocked by ${ticket ?? 'anything other than tickets'}`);
            }

            return { changes: { blockedBy }, log: { type: 'unblock', ticket, author } };
        }, { anyStatus: true });
    }

    /** Archives the ticket if it is finished and had no activity since the cutoff. Returns whether it did. */
    archive(cutoff: Date): boolean {
        const files = this.board.files;

        return withLock(files.ticketLock(this.args), () => {
            const latest = readMeta(files.meta(this.path));

            if (latest === undefined
                || ! this.board.isEnd(latest.status)
                || Date.parse(latest.updatedAt) > cutoff.getTime()
            ) {
                return false;
            }

            const target = files.archive({ ...this.args, updatedAt: latest.updatedAt });
            const link = this.linkPath(latest.status);

            fs.mkdirSync(dirname(target), { recursive: true });
            fs.renameSync(this.path, target);

            if (isLink(link)) {
                fs.unlinkSync(link);
            }

            this.current = latest;
            this.archivePath = target;

            return true;
        });
    }

    private checkBlocker(id: string): void {
        const blocker = this.board.findAnywhere(id);

        if (blocker === undefined) {
            throw new NotFoundError(`Ticket ${id} does not exist`);
        }

        if (blocker.isFinished()) {
            throw new Error(`${id} is already ${blocker.status}, so it can't block ${this.id}`);
        }

        // finished blockers count here too: if one is reopened, the loop would be real
        const seen = new Set<string>();
        const queue = [id];

        for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
            if (next === this.id) {
                throw new Error(`${id} can't block ${this.id}, because it is waiting on ${this.id} itself`);
            }

            if (! seen.has(next)) {
                seen.add(next);
                const blockers = this.board.findAnywhere(next)?.meta.blockedBy ?? [];
                queue.push(...blockers.flatMap((blocker) => blocker.ticket ?? []));
            }
        }
    }

    /** Leaves a note on the tickets this one was blocking. It also restarts their stale clock. */
    private tellBlocked(comment?: string): void {
        this.board.allBoards()
            .flatMap((board) => board.tickets())
            .filter((ticket) => ticket.meta.blockedBy.some((blocker) => blocker.ticket === this.id))
            .forEach((ticket) => ticket.write(() => ({
                log: { type: 'blocker-finished', ticket: this.id, status: this.status, comment },
            }), { anyStatus: true }));
    }

    /**
     * Locks the ticket and re-reads it before writing: without that, two agents that
     * both loaded it as ready could both move it to in-progress.
     */
    private write(fn: (latest: TicketMeta) => Write, { anyStatus = false } = {}): void {
        const files = this.board.files;

        if (this.archived) {
            throw new Error(`${this.id} is archived, so it can't be changed`);
        }

        withLock(files.ticketLock(this.args), () => {
            const latest = readMeta(files.meta(this.path));

            if (latest === undefined) {
                throw new NotFoundError(`Ticket ${this.id} no longer exists on board ${this.board.id}`);
            }

            if (! anyStatus && latest.status !== this.status) {
                throw new ConflictError(`${this.id}: expected status ${this.status}, but it is now ${latest.status}`);
            }

            this.current = latest;

            const { changes, content, log } = fn(latest);
            const events = log === undefined ? [] : [log].flat();
            const at = new Date().toISOString();
            // checked up front so a bad field doesn't leave only part of it written
            events.forEach(checkLogEvent);
            const updated = validateMeta({ ...latest, ...changes, updatedAt: at });

            if (content !== undefined) {
                writeAtomic(this.contentPath, content);
            }

            // the meta decides where a ticket is; repair() fixes the link if we crash in between
            writeMeta(files.meta(this.path), updated);
            this.current = updated;

            if (updated.keywords.join() !== latest.keywords.join()) {
                indexTicket(this);
            }

            if (updated.status !== latest.status) {
                this.moveLink(latest.status, updated.status);
            }

            events.forEach((event) => appendLog(files.log(this.path), { at, ...event }));

            // an abort hands the ticket back, so on the board it counts as a release
            const activity = events
                .map((event) => ({ ...event, type: event.type === 'abort' ? 'release' : event.type }))
                .find((event): event is LogEvent & { type: 'take' | 'move' | 'release' } =>
                    event.type === 'take' || event.type === 'move' || event.type === 'release');

            if (activity !== undefined) {
                appendActivity(files.activityDay({ ...this.args, at }), {
                    at,
                    ticket: this.id,
                    type: activity.type,
                    from: latest.status,
                    to: updated.status,
                    pulled: latest.takenAt === null && updated.takenAt !== null,
                    author: activity.author,
                });
            }
        });
    }

    /** Renames the link, so the ticket is never in zero or two status folders. */
    private moveLink(from: string, to: string): void {
        const target = this.linkPath(to);
        fs.mkdirSync(dirname(target), { recursive: true });

        const renamed = ignoreMissing(() => {
            fs.renameSync(this.linkPath(from), target);
            return true;
        });

        if (! renamed) {
            linkTo(target, this.path);
        }
    }

    /** Links the ticket into its status folder. Returns false if it already was. */
    link(): boolean {
        return linkTo(this.linkPath(this.status), this.path);
    }

    private linkPath(status: string): string {
        return join(this.board.status(status).path, this.id);
    }
}

/** The open ones, e.g. "DEV-4, waiting on the owner". */
export function describeBlockers(blockers: BlockerState[]): string {
    return blockers
        .filter((blocker) => blocker.blocking)
        .map((blocker) => blocker.ticket ?? blocker.reason)
        .join(', ');
}

function linkTo(link: string, path: string): boolean {
    // relative, so the links still work when the root is mounted somewhere else
    const target = relative(dirname(link), path);

    if (ignoreMissing(() => fs.readlinkSync(link)) === target) {
        return false;
    }

    fs.mkdirSync(dirname(link), { recursive: true });
    ignoreMissing(() => fs.unlinkSync(link));
    fs.symlinkSync(target, link);

    return true;
}
