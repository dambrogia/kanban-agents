import type { Board } from '#src/service/board';
import { ConflictError, NotFoundError } from '#src/service/errors';
import { withLock } from '#src/service/lock';
import type { Ticket } from '#src/service/ticket';

export type PopOptions = {
    /** Only these statuses. Each has to be on at least one of the boards. */
    statuses?: string[] | undefined;
    /**
     * Only take one while fewer tickets than this are taken on these boards together. A pop only checks its own
     * boards: if another group shares one of them, that group's pops use up room here too.
     */
    maxTaken?: number | undefined;
};

/**
 * The queue of several boards as one: by priority (lowest number first), then furthest along its board's
 * workflow, then oldest. Ticket numbers can't be compared between boards, so age goes by createdAt.
 */
export function queueOf(boards: Board[], statuses: string[] = []): Ticket[] {
    const unknown = statuses.filter((id) => ! boards.some((board) => board.hasStatus(id)));

    if (unknown.length > 0) {
        throw new NotFoundError(`Status ${unknown.join(', ')} is not on board ${boards.map((board) => board.id).join(', ')}`);
    }

    return unique(boards)
        .flatMap((board) => {
            const own = statuses.filter((id) => board.hasStatus(id));

            // asked for statuses that this board doesn't have, so nothing from it
            return statuses.length > 0 && own.length === 0 ? [] : board.queue(own);
        })
        .map((ticket) => ({ ticket, progress: ticket.board.progressOf(ticket.status) }))
        .sort((a, b) => a.ticket.meta.priority - b.ticket.meta.priority
            || b.progress - a.progress
            || a.ticket.meta.createdAt.localeCompare(b.ticket.meta.createdAt)
            || a.ticket.number - b.ticket.number)
        .map(({ ticket }) => ticket);
}

/** Takes the next ticket from these boards, so nobody else gets it. Its status stays the same. */
export function popFrom(boards: Board[], { statuses = [], maxTaken }: PopOptions = {}): Ticket | undefined {
    const listed = unique(boards);

    if (maxTaken === undefined) {
        return takeNext(listed, statuses);
    }

    // two pops at once could otherwise both see room for one more. Locked in a fixed order, so that pops
    // for groups that share a board can't each hold a lock the other one waits for.
    const locks = [...listed].sort((a, b) => a.id.localeCompare(b.id)).map((board) => board.files.popLock({ board: board.id }));
    const take = () => listed.reduce((sum, board) => sum + board.taken().length, 0) < maxTaken
        ? takeNext(listed, statuses)
        : undefined;

    return locks.reduceRight<() => Ticket | undefined>((inner, lock) => () => withLock(lock, inner), take)();
}

function takeNext(boards: Board[], statuses: string[]): Ticket | undefined {
    for (const ticket of queueOf(boards, statuses)) {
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

function unique(boards: Board[]): Board[] {
    return [...new Map(boards.map((board) => [board.id, board])).values()];
}
