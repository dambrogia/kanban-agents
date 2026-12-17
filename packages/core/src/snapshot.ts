import { Board, type Column } from './board.js';
import type { KanbanConfig } from './config.js';
import { NotFoundError } from './errors.js';
import type { Tx } from './storage.js';
import { numberOf, type Blocker, type TicketMeta } from './ticket.js';

export type BlockerState = Blocker & {
    /** Where the blocking ticket is now. Null if it isn't a ticket, or is gone. */
    status: string | null;
    /** False once the blocking ticket is in its end column. */
    blocking: boolean;
};

export type StaleTicket = { ticket: TicketMeta; idleMinutes: number; limitMinutes: number };

/**
 * Every unarchived ticket on every board, and the archived ones they are blocked by, as of the start of a transaction.
 * The rules need all of them: blockers and the WIP exception reach across boards.
 */
export class Snapshot {
    private readonly byId: Map<string, TicketMeta>;
    private readonly boards: Map<string, Board>;

    static async load(tx: Tx, config: KanbanConfig): Promise<Snapshot> {
        const tickets = await tx.tickets({ archived: false });
        const known = new Set(tickets.map((ticket) => ticket.id));
        const missing = [...new Set(tickets.flatMap((ticket) => ticket.blockedBy.flatMap((blocker) => blocker.ticket ?? [])))]
            .filter((id) => ! known.has(id));
        const archived = missing.length === 0 ? [] : await tx.tickets({ ids: missing });

        return new Snapshot(config, [...tickets, ...archived]);
    }

    constructor(public readonly config: KanbanConfig, tickets: TicketMeta[]) {
        this.byId = new Map(tickets.map((ticket) => [ticket.id, ticket]));
        this.boards = new Map(Board.all(config).map((board) => [board.id, board]));
    }

    get(id: string): TicketMeta | undefined {
        return this.byId.get(id);
    }

    /** Keeps the snapshot current after a write. */
    set(ticket: TicketMeta): void {
        this.byId.set(ticket.id, ticket);
    }

    boardOf(ticket: TicketMeta): Board {
        const board = this.boards.get(ticket.board);

        if (board === undefined) {
            throw new NotFoundError(`Board ${ticket.board} of ${ticket.id} is no longer in the config`);
        }

        return board;
    }

    /** Unarchived tickets anywhere, in no particular order. */
    all(): TicketMeta[] {
        return [...this.byId.values()].filter((ticket) => ticket.archivedAt === null && this.boards.get(ticket.board)?.hasStatus(ticket.status));
    }

    /** Tickets in a column, by priority (lowest number first), then oldest. */
    inColumn(board: Board, column: Column): TicketMeta[] {
        return this.all()
            .filter((ticket) => ticket.board === board.id && board.columnOf(ticket.status).id === column.id)
            .sort((a, b) => a.priority - b.priority || numberOf(a.id) - numberOf(b.id));
    }

    /** Unfinished tickets: by priority (lowest number first), then closest to done, then oldest. */
    unfinished(board: Board): TicketMeta[] {
        return this.all()
            .filter((ticket) => ticket.board === board.id && ! board.isEnd(ticket.status))
            .sort((a, b) => a.priority - b.priority
                || board.positionOf(b.status) - board.positionOf(a.status)
                || numberOf(a.id) - numberOf(b.id));
    }

    isFinished(ticket: TicketMeta): boolean {
        return this.boardOf(ticket).isEnd(ticket.status);
    }

    blockers(ticket: TicketMeta): BlockerState[] {
        return ticket.blockedBy.map((blocker) => {
            const found = blocker.ticket === undefined ? undefined : this.get(blocker.ticket);
            // a ticket whose board or status left the config counts as gone: still blocking, until someone unblocks
            const board = found && this.boards.get(found.board);
            const known = found !== undefined && board !== undefined && board.hasStatus(found.status);

            return {
                ...blocker,
                status: known ? found.status : null,
                blocking: ! known || ! board.isEnd(found.status),
            };
        });
    }

    isBlocked(ticket: TicketMeta): boolean {
        return this.blockers(ticket).some((blocker) => blocker.blocking);
    }

    /** Whether it is kept out of the queue until later. */
    isDelayed(ticket: TicketMeta): boolean {
        return Date.parse(ticket.waitUntil ?? '') > Date.now();
    }

    /** When the ticket was last active, or became available after a delay. */
    idleSince(ticket: TicketMeta): number {
        return Math.max(Date.parse(ticket.updatedAt), Date.parse(ticket.waitUntil ?? ticket.updatedAt));
    }

    /** How many times the ticket has entered its current status. High means it keeps bouncing back. */
    visits(ticket: TicketMeta): number {
        return ticket.visits[ticket.status] ?? 0;
    }

    /** Whether it keeps coming back to its current status, going by the limit of that status. */
    isLooping(ticket: TicketMeta): boolean {
        const limit = this.boardOf(ticket).status(ticket.status).loopingAfterVisits;

        return limit !== undefined && this.visits(ticket) >= limit;
    }

    /** How many tickets are started but not finished, going by the columns that count. */
    wip(board: Board): number {
        return this.all().filter((ticket) => ticket.board === board.id && board.columnOf(ticket.status).countsTowardWip).length;
    }

    isFull(board: Board): boolean {
        return board.wipLimit !== undefined && this.wip(board) >= board.wipLimit;
    }

    /**
     * IDs of the tickets that started work is waiting on, directly or through other blockers.
     * They may start despite the WIP limit: otherwise a board full of blocked tickets would never move again.
     */
    neededByStartedWork(): Set<string> {
        const needed = new Set<string>();
        const waiting = this.all().filter((ticket) => ! this.isFinished(ticket) && ! this.boardOf(ticket).isStart(ticket.status));

        for (let ticket = waiting.pop(); ticket !== undefined; ticket = waiting.pop()) {
            for (const blocker of this.blockers(ticket)) {
                if (blocker.ticket === undefined || ! blocker.blocking || needed.has(blocker.ticket)) {
                    continue;
                }

                needed.add(blocker.ticket);
                const found = this.get(blocker.ticket);

                if (found !== undefined) {
                    waiting.push(found);
                }
            }
        }

        return needed;
    }

    /** The statuses this ticket could move to if the board wasn't at its WIP limit. */
    fullEdges(ticket: TicketMeta): string[] {
        const board = this.boardOf(ticket);
        const edges = Object.keys(board.status(ticket.status).edges).filter((to) => board.startsWork(ticket.status, to));

        if (edges.length === 0 || ! this.isFull(board) || this.neededByStartedWork().has(ticket.id)) {
            return [];
        }

        return edges;
    }

    /** The statuses this ticket can move to right now, with when to choose each. */
    edges(ticket: TicketMeta): Record<string, string> {
        const board = this.boardOf(ticket);
        const blocked = this.isBlocked(ticket);
        const full = this.fullEdges(ticket);

        return Object.fromEntries(
            Object.entries(board.status(ticket.status).edges)
                .filter(([to]) => (! blocked || board.isEnd(to)) && ! full.includes(to))
        );
    }

    /** Tickets that are waiting for someone to work on them, next one first. */
    queue(board: Board, statuses: string[] = []): TicketMeta[] {
        const wanted = statuses.map((id) => board.status(id).id);
        const full = this.isFull(board);
        const needed = full ? this.neededByStartedWork() : new Set<string>();

        return this.unfinished(board)
            .filter((ticket) => wanted.length === 0 || wanted.includes(ticket.status))
            .filter((ticket) => board.status(ticket.status).hitl === false)
            .filter((ticket) => ticket.takenAt === null && ticket.hold === null && ! this.isDelayed(ticket) && ! this.isBlocked(ticket))
            .filter((ticket) => ! full || needed.has(ticket.id) || ! this.isWaitingToStart(board, ticket));
    }

    /**
     * The queue of several boards as one: by priority (lowest number first), then furthest along its board's
     * workflow, then oldest. Ticket numbers can't be compared between boards, so age goes by createdAt.
     */
    queueOf(boards: Board[], statuses: string[] = []): TicketMeta[] {
        const unknown = statuses.filter((id) => ! boards.some((board) => board.hasStatus(id)));

        if (unknown.length > 0) {
            throw new NotFoundError(`Status ${unknown.join(', ')} is not on board ${boards.map((board) => board.id).join(', ')}`);
        }

        return uniqueBoards(boards)
            .flatMap((board) => {
                const own = statuses.filter((id) => board.hasStatus(id));

                // asked for statuses that this board doesn't have, so nothing from it
                return statuses.length > 0 && own.length === 0 ? [] : this.queue(board, own);
            })
            .map((ticket) => ({ ticket, progress: this.boardOf(ticket).progressOf(ticket.status) }))
            .sort((a, b) => a.ticket.priority - b.ticket.priority
                || b.progress - a.progress
                || a.ticket.createdAt.localeCompare(b.ticket.createdAt)
                || numberOf(a.ticket.id) - numberOf(b.ticket.id))
            .map(({ ticket }) => ticket);
    }

    /** Whether leaving the start column is the only way forward for this ticket. */
    private isWaitingToStart(board: Board, ticket: TicketMeta): boolean {
        const next = Object.keys(board.status(ticket.status).edges).filter((to) => ! board.isStart(to) && ! board.isEnd(to));

        return next.length > 0 && next.every((to) => board.startsWork(ticket.status, to));
    }

    taken(board: Board): TicketMeta[] {
        return this.unfinished(board).filter((ticket) => ticket.takenAt !== null);
    }

    blocked(board: Board): TicketMeta[] {
        return this.unfinished(board).filter((ticket) => this.isBlocked(ticket));
    }

    /**
     * Tickets without activity for too long, longest idle first. Each status has one limit
     * for waiting tickets and one for taken tickets.
     */
    stale(board: Board): StaleTicket[] {
        return this.unfinished(board)
            .map((ticket) => {
                const { staleAfterMinutes, takenStaleAfterMinutes } = board.status(ticket.status);

                return {
                    ticket,
                    idleMinutes: (Date.now() - this.idleSince(ticket)) / 60_000,
                    limitMinutes: (ticket.takenAt === null ? staleAfterMinutes : takenStaleAfterMinutes) ?? Infinity,
                };
            })
            .filter(({ idleMinutes, limitMinutes }) => idleMinutes > limitMinutes)
            // blocked tickets are waiting on purpose
            .filter(({ ticket }) => ! this.isBlocked(ticket))
            .sort((a, b) => b.idleMinutes - a.idleMinutes);
    }
}

export function uniqueBoards(boards: Board[]): Board[] {
    return [...new Map(boards.map((board) => [board.id, board])).values()];
}

/** The open ones, e.g. "DEV-4, waiting on the owner". */
export function describeBlockers(blockers: BlockerState[]): string {
    return blockers
        .filter((blocker) => blocker.blocking)
        .map((blocker) => blocker.ticket ?? blocker.reason)
        .join(', ');
}
