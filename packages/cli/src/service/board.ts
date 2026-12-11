import * as fs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { readActivity, type Activity } from '#src/service/activity';
import { Column } from '#src/service/column';
import type { BoardConfig, KanbanConfig } from '#src/service/config';
import { ConflictError, NotFoundError } from '#src/service/errors';
import { childDirs, childLinks, FileStructure, ignoreMissing, isLink, writeAtomic } from '#src/service/file-structure';
import { withLock } from '#src/service/lock';
import { indexTicket } from '#src/service/search';
import type { Status } from '#src/service/status';
import { Ticket } from '#src/service/ticket';
import { minutesFromNow, readMeta, validateMeta, writeMeta } from '#src/service/ticket-meta';

export type TicketCreate = {
    title: string;
    /** Ascending: 1 comes first. */
    priority: number;
    /** Must be in the start column. Defaults to the first status there. */
    status?: string | undefined;
    tags?: string[] | undefined;
    keywords?: string[] | undefined;
    assignees?: string[] | undefined;
    /** Keeps it out of the queue for this long. The default comes from the status. */
    delayMinutes?: number | undefined;
    content?: string | undefined;
};

export type HealthOptions = {
    /** How far back to look. Longer than the time between two pulls, or it fails in between. */
    minutes: number;
    /** Tickets that should be pulled in that time, if any were waiting. */
    minPulled: number;
    /** With this many tickets taken, the board counts as busy even without new pulls. */
    minTaken?: number | undefined;
};

export type StaleTicket = { ticket: Ticket; idleMinutes: number; limitMinutes: number };

export class Board {
    public readonly id: string;
    public readonly label: string;
    public readonly prefix: string;
    public readonly wipLimit: number | undefined;
    public readonly files: FileStructure;

    private config: BoardConfig;
    private kanban: KanbanConfig;

    static all(config: KanbanConfig): Board[] {
        return Object.keys(config.boards).map((id) => new Board(id, config));
    }

    /** Finds a board by its ID or its prefix. */
    static find(idOrPrefix: string, config: KanbanConfig): Board {
        const board = Board.all(config).find(({ id, prefix }) => [id, prefix].includes(idOrPrefix));

        if (board === undefined) {
            throw new NotFoundError(`Board ${idOrPrefix} is not in the config`);
        }

        return board;
    }

    /** Finds a ticket on any board, going by its prefix. */
    static ticket(id: string, config: KanbanConfig): Ticket {
        return Board.find(id.split('-')[0]!, config).ticket(id);
    }

    constructor(id: string, config: KanbanConfig) {
        const board = Object.values(config.boards).find((board) => board.id === id);

        if (board === undefined) {
            throw new NotFoundError(`Board ${id} is not in the config`);
        }

        this.id = board.id;
        this.label = board.label;
        this.prefix = board.prefix;
        this.wipLimit = board.wipLimit;
        this.config = board;
        this.kanban = config;
        this.files = new FileStructure(config.root, config.fileType);
    }

    allBoards(): Board[] {
        return Board.all(this.kanban);
    }

    /** Creates any missing folders. Safe to run again after a config change. */
    init(): void {
        fs.mkdirSync(this.files.tickets({ board: this.id }), { recursive: true });
        this.statuses().forEach((status) => fs.mkdirSync(status.path, { recursive: true }));
    }

    columns(): Column[] {
        return Object.values(this.config.columns).map((column) => new Column(this, column));
    }

    column(id: string): Column {
        const column = this.columns().find((column) => column.id === id);

        if (column === undefined) {
            throw new NotFoundError(`Column ${id} is not on board ${this.id}`);
        }

        return column;
    }

    statuses(): Status[] {
        return this.columns().flatMap((column) => column.statuses());
    }

    status(id: string): Status {
        const status = this.statuses().find((status) => status.id === id);

        if (status === undefined) {
            throw new NotFoundError(`Status ${id} is not on board ${this.id}`);
        }

        return status;
    }

    columnOf(status: string): Column {
        return this.status(status).column;
    }

    isStart(status: string): boolean {
        return this.columnOf(status).start;
    }

    isEnd(status: string): boolean {
        return this.columnOf(status).end;
    }

    canMove(from: string, to: string): boolean {
        return Object.hasOwn(this.status(from).edges, this.status(to).id);
    }

    /** How many tickets are started but not finished, going by the columns that count. */
    wip(): number {
        return this.columns()
            .filter((column) => column.countsTowardWip)
            .flatMap((column) => column.tickets())
            .length;
    }

    /** Only for tickets in the start column: once started, a ticket can always move on. */
    startsWork(from: string, to: string): boolean {
        return this.isStart(from) && this.columnOf(to).countsTowardWip;
    }

    isFull(): boolean {
        return this.wipLimit !== undefined && this.wip() >= this.wipLimit;
    }

    /**
     * IDs of the tickets that started work is waiting on, directly or through other blockers.
     * They may start despite the WIP limit: otherwise a board full of blocked tickets would never move again.
     */
    neededByStartedWork(): Set<string> {
        const needed = new Set<string>();
        const waiting = this.allBoards()
            .flatMap((board) => board.tickets())
            .filter((ticket) => ! ticket.board.isStart(ticket.status));

        for (let ticket = waiting.pop(); ticket !== undefined; ticket = waiting.pop()) {
            for (const blocker of ticket.blockers()) {
                if (blocker.ticket === undefined || ! blocker.blocking || needed.has(blocker.ticket)) {
                    continue;
                }

                needed.add(blocker.ticket);
                waiting.push(...[this.findAnywhere(blocker.ticket)].filter((found) => found !== undefined));
            }
        }

        return needed;
    }

    createTicket(args: TicketCreate): Ticket {
        const status = args.status ?? this.statuses().find((status) => status.column.start)!.id;

        if (! this.isStart(status)) {
            throw new Error(`New tickets must be in the start column, but ${status} is not`);
        }

        const at = new Date().toISOString();
        // checked before a number is used up
        const meta = validateMeta({
            id: '',
            title: args.title,
            status,
            priority: args.priority,
            tags: args.tags ?? [],
            keywords: args.keywords ?? [],
            assignees: args.assignees ?? [],
            takenAt: null,
            waitUntil: minutesFromNow(args.delayMinutes ?? this.status(status).delayMinutes),
            blockedBy: [],
            createdAt: at,
            updatedAt: at,
        });

        this.init();

        const ticket = new Ticket(this, { ...meta, id: this.nextId() });
        const files = { board: this.id, ticket: ticket.id };

        withLock(this.files.ticketLock(files), () => {
            // not recursive: fails rather than overwriting an existing ticket
            fs.mkdirSync(ticket.path);
            fs.writeFileSync(ticket.contentPath, args.content ?? '');
            // the ticket exists once its meta does
            writeMeta(this.files.meta(ticket.path), ticket.meta);
            ticket.link();

            if (ticket.meta.keywords.length > 0) {
                indexTicket(ticket);
            }
        });

        return ticket;
    }

    ticket(id: string): Ticket {
        const ticket = this.findTicket(id);

        if (ticket === undefined) {
            throw new NotFoundError(`Ticket ${id} is not on board ${this.id}`);
        }

        return ticket;
    }

    /** Looks in the archives too. */
    findTicket(id: string): Ticket | undefined {
        return this.findActive(id) ?? this.findArchived(id);
    }

    findActive(id: string): Ticket | undefined {
        if (! this.isTicketId(id)) {
            return undefined;
        }

        return this.ticketAt(this.files.ticket({ board: this.id, ticket: id }));
    }

    /** Loads a ticket from its folder in tickets or archives. */
    ticketAt(path: string): Ticket | undefined {
        const meta = readMeta(this.files.meta(path));
        const archived = dirname(path) !== this.files.tickets({ board: this.id });

        return meta && new Ticket(this, meta, archived ? path : undefined);
    }

    /** The ID and folder of every ticket, archived or not. */
    ticketPaths(): [id: string, path: string][] {
        const active = this.files.tickets({ board: this.id });
        // tickets first: one that gets archived in between is then listed twice instead of not at all
        const paths = [active].flatMap(subDirs).concat(this.archiveDays().flatMap(subDirs));

        return [...new Map(paths.map((path) => [basename(path), path])).entries()].filter(([id]) => this.isTicketId(id));
    }

    private archiveDays(): string[] {
        return subDirs(this.files.archives({ board: this.id })).flatMap(subDirs).flatMap(subDirs);
    }

    private findArchived(id: string): Ticket | undefined {
        if (! this.isTicketId(id)) {
            return undefined;
        }

        const path = this.archiveDays().map((day) => join(day, id)).find((path) => fs.existsSync(path));

        return path === undefined ? undefined : this.ticketAt(path);
    }

    /** Archives finished tickets without activity for this many days. Returns the ones it archived. */
    archive(days: number): Ticket[] {
        const cutoff = new Date(Date.now() - days * 24 * 3_600_000);

        return this.columns()
            .filter((column) => column.end)
            .flatMap((column) => column.tickets())
            .filter((ticket) => ticket.archive(cutoff));
    }

    /** Like findTicket, but the ticket can be on another board. */
    findAnywhere(id: string): Ticket | undefined {
        return this.allBoards().map((board) => board.findTicket(id)).find((ticket) => ticket !== undefined);
    }

    /** Unfinished tickets: by priority (lowest number first), then closest to done, then oldest. */
    tickets(): Ticket[] {
        return this.columns()
            .filter((column) => ! column.end)
            .flatMap((column, position) => column.tickets().map((ticket) => ({ ticket, position })))
            .sort((a, b) => a.ticket.meta.priority - b.ticket.meta.priority
                || b.position - a.position
                || a.ticket.number - b.ticket.number)
            .map(({ ticket }) => ticket);
    }

    /** Tickets that are waiting for someone to work on them, next one first. */
    queue(statuses: string[] = []): Ticket[] {
        const wanted = statuses.map((id) => this.status(id).id);
        const full = this.isFull();
        const needed = full ? this.neededByStartedWork() : new Set<string>();

        return this.tickets()
            .filter((ticket) => wanted.length === 0 || wanted.includes(ticket.status))
            .filter((ticket) => this.status(ticket.status).queued)
            .filter((ticket) => ticket.meta.takenAt === null && ! ticket.isDelayed() && ! ticket.isBlocked())
            .filter((ticket) => ! full || needed.has(ticket.id) || ! this.isWaitingToStart(ticket));
    }

    /** Whether leaving the start column is the only way forward for this ticket. */
    private isWaitingToStart(ticket: Ticket): boolean {
        const next = Object.keys(this.status(ticket.status).edges).filter((to) => ! this.isStart(to) && ! this.isEnd(to));

        return next.length > 0 && next.every((to) => this.startsWork(ticket.status, to));
    }

    /**
     * Takes the next ticket in the queue, so nobody else gets it. Its status stays the same.
     * With maxTaken, only while fewer tickets than that are taken on the board.
     */
    pop(statuses: string[] = [], { maxTaken }: { maxTaken?: number | undefined } = {}): Ticket | undefined {
        if (maxTaken === undefined) {
            return this.takeNext(statuses);
        }

        // two pops at once could otherwise both see room for one more
        return withLock(this.files.popLock({ board: this.id }), () => this.taken().length < maxTaken
            ? this.takeNext(statuses)
            : undefined);
    }

    taken(): Ticket[] {
        return this.tickets().filter((ticket) => ticket.meta.takenAt !== null);
    }

    private takeNext(statuses: string[]): Ticket | undefined {
        for (const ticket of this.queue(statuses)) {
            try {
                ticket.take();
                return ticket;
            } catch (error) {
                // someone else got to this one first, so try the next
                if (! (error instanceof ConflictError || error instanceof NotFoundError)) {
                    throw error;
                }
            }
        }

        return undefined;
    }

    blocked(): Ticket[] {
        return this.tickets().filter((ticket) => ticket.isBlocked());
    }

    /**
     * Tickets without activity for too long, longest idle first. Each status has one limit
     * for waiting tickets and one for taken tickets.
     */
    stale(): StaleTicket[] {
        return this.tickets()
            .map((ticket) => {
                const { staleAfterMinutes, takenStaleAfterMinutes } = this.status(ticket.status);

                return {
                    ticket,
                    idleMinutes: (Date.now() - ticket.idleSince()) / 60_000,
                    limitMinutes: (ticket.meta.takenAt === null ? staleAfterMinutes : takenStaleAfterMinutes) ?? Infinity,
                };
            })
            .filter(({ idleMinutes, limitMinutes }) => idleMinutes > limitMinutes)
            // blocked tickets are waiting on purpose
            .filter(({ ticket }) => ! ticket.isBlocked())
            .sort((a, b) => b.idleMinutes - a.idleMinutes);
    }

    /** Takes, moves and releases on this board, oldest first. */
    activity(options: { since?: Date | undefined; last?: number | undefined } = {}): Activity[] {
        return readActivity(this.files.activity({ board: this.id }), options);
    }

    /** Whether work gets done, with the numbers behind it. */
    health({ minutes, minPulled, minTaken }: HealthOptions) {
        const since = new Date(Date.now() - minutes * 60_000);
        const tickets = this.tickets();
        const queue = this.queue();
        const activity = this.activity({ since });
        const stale = this.stale().map(({ ticket }) => ticket.id);
        const looping = tickets.filter((ticket) => ticket.isLooping()).map((ticket) => ticket.id);

        const taken = this.taken().length;
        const blocked = tickets.filter((ticket) => ticket.isBlocked()).length;
        const delayed = tickets.filter((ticket) => ticket.isDelayed()).length;
        const withPeople = tickets.filter((ticket) => ! this.status(ticket.status).queued && ! ticket.isBlocked()).length;
        const pulled = activity.filter((entry) => entry.pulled).length;
        const moved = activity.filter((entry) => entry.type === 'move').length;

        // a ticket that only just arrived can't have been pulled yet
        const waiting = queue.filter((ticket) => ticket.idleSince() <= since.getTime()).length;
        const busy = minTaken !== undefined && taken >= minTaken;
        const problems: string[] = [];

        if (waiting > 0 && pulled < minPulled && ! busy) {
            problems.push(`pulled ${pulled} of at least ${minPulled} in ${minutes} minutes, while ${waiting} waited in the queue all that time`);
        }

        if (tickets.length > 0 && queue.length + taken + delayed + withPeople === 0) {
            problems.push(`stuck: none of the ${tickets.length} unfinished tickets can be worked on, ${blocked} are blocked`);
        }

        if (stale.length > 0) {
            problems.push(`stale: ${stale.join(', ')}`);
        }

        if (looping.length > 0) {
            problems.push(`looping: ${looping.join(', ')}`);
        }

        return {
            healthy: problems.length === 0,
            problems,
            minutes,
            pulled,
            moved,
            queue: queue.length,
            taken,
            delayed,
            blocked,
            withPeople,
            stale,
            looping,
        };
    }

    /**
     * Makes the links match each ticket's meta, e.g. after a crash halfway through a move.
     * Returns the IDs of the tickets whose links were wrong.
     */
    repair(): string[] {
        const tickets = childDirs(this.files.tickets({ board: this.id }));
        const links = this.statuses().flatMap((status) => childLinks(status.path));
        const ids = new Set([...tickets, ...links].filter((id) => this.isTicketId(id)));

        return [...ids].filter((id) => withLock(
            this.files.ticketLock({ board: this.id, ticket: id }),
            () => this.repairLinks(id)
        ));
    }

    private repairLinks(id: string): boolean {
        const ticket = this.findActive(id);
        // linked first, so a reader never finds the ticket in no folder at all
        let repaired = ticket?.link() ?? false;

        for (const status of this.statuses()) {
            const link = join(status.path, id);

            if (status.id !== ticket?.status && isLink(link)) {
                fs.unlinkSync(link);
                repaired = true;
            }
        }

        return repaired;
    }

    private isTicketId(id: string): boolean {
        const [prefix, number, ...rest] = id.split('-');

        return prefix === this.prefix && /^[1-9]\d*$/.test(number ?? '') && rest.length === 0;
    }

    /** Counted rather than scanned for, so archived tickets' numbers aren't reused. */
    private nextId(): string {
        const file = this.files.counter({ board: this.id });

        return withLock(this.files.boardLock({ board: this.id }), () => {
            const last = Number(ignoreMissing(() => fs.readFileSync(file, 'utf8')) ?? 0);

            if (! Number.isSafeInteger(last) || last < 0) {
                throw new Error(`Invalid ticket counter ${file}`);
            }

            writeAtomic(file, `${last + 1}\n`);

            return `${this.prefix}-${last + 1}`;
        });
    }
}

function subDirs(dir: string): string[] {
    return childDirs(dir).map((name) => join(dir, name));
}
