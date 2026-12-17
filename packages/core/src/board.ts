import type { BoardConfig, Hitl, KanbanConfig } from './config.js';
import { NotFoundError } from './errors.js';

export type Column = {
    id: string;
    label: string;
    start: boolean;
    end: boolean;
    countsTowardWip: boolean;
};

export type Status = {
    id: string;
    label: string;
    column: Column;
    /** For tickets that wait here. */
    staleAfterMinutes: number | null;
    /** For tickets that someone took. */
    takenStaleAfterMinutes: number | null;
    /** False when people do the work here, so the queue doesn't offer these tickets. */
    /** False where agents do the work. Otherwise why people handle the status. */
    hitl: false | Hitl;
    loopingAfterVisits: number | undefined;
    delayMinutes: number | undefined;
    /** Statuses a ticket can move to from this one, with when to choose each. */
    edges: Readonly<Record<string, string>>;
};

/** What the config says about one board. No tickets. */
export class Board {
    public readonly id: string;
    public readonly label: string;
    public readonly prefix: string;
    public readonly wipLimit: number | undefined;
    /** The shared workflow its columns come from, if any. */
    public readonly workflow: string | undefined;

    private readonly columnList: Column[];
    private readonly statusMap: Map<string, Status>;

    static all(config: KanbanConfig): Board[] {
        return Object.values(config.boards).map((board) => new Board(board));
    }

    /** Finds a board by its ID or its prefix. */
    static find(config: KanbanConfig, idOrPrefix: string): Board {
        const board = Board.all(config).find(({ id, prefix }) => [id, prefix].includes(idOrPrefix));

        if (board === undefined) {
            throw new NotFoundError(`Board ${idOrPrefix} is not in the config`);
        }

        return board;
    }

    /** The board a ticket ID belongs to, going by its prefix. */
    static ofTicket(config: KanbanConfig, id: string): Board {
        const board = Board.all(config).find((board) => board.isTicketId(id));

        if (board === undefined) {
            throw new NotFoundError(`Ticket ${id} is not on any board`);
        }

        return board;
    }

    constructor(config: BoardConfig) {
        this.id = config.id;
        this.label = config.label;
        this.prefix = config.prefix;
        this.wipLimit = config.wipLimit;
        this.workflow = config.workflow;
        this.columnList = [];
        this.statusMap = new Map();

        for (const column of Object.values(config.columns)) {
            const start = column.start ?? false;
            const end = column.end ?? false;
            const info: Column = {
                id: column.id,
                label: column.label,
                start,
                end,
                countsTowardWip: ! start && ! end && column.countsTowardWip !== false,
            };
            this.columnList.push(info);

            for (const status of Object.values(column.statuses)) {
                this.statusMap.set(status.id, {
                    id: status.id,
                    label: status.label,
                    column: info,
                    staleAfterMinutes: status.staleAfterMinutes,
                    takenStaleAfterMinutes: status.takenStaleAfterMinutes,
                    hitl: status.hitl ?? false,
                    loopingAfterVisits: status.loopingAfterVisits,
                    delayMinutes: status.delayMinutes,
                    edges: status.edges,
                });
            }
        }
    }

    columns(): Column[] {
        return this.columnList;
    }

    column(id: string): Column {
        const column = this.columnList.find((column) => column.id === id);

        if (column === undefined) {
            throw new NotFoundError(`Column ${id} is not on board ${this.id}`);
        }

        return column;
    }

    statuses(column?: string): Status[] {
        const all = [...this.statusMap.values()];

        return column === undefined ? all : all.filter((status) => status.column.id === this.column(column).id);
    }

    status(id: string): Status {
        const status = this.statusMap.get(id);

        if (status === undefined) {
            throw new NotFoundError(`Status ${id} is not on board ${this.id}`);
        }

        return status;
    }

    hasStatus(id: string): boolean {
        return this.statusMap.has(id);
    }

    /** Where new tickets go when no status is given. */
    firstStatus(): Status {
        return this.statuses().find((status) => status.column.start)!;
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

    /** Only for tickets in the start column: once started, a ticket can always move on. */
    startsWork(from: string, to: string): boolean {
        return this.isStart(from) && this.columnOf(to).countsTowardWip;
    }

    /** How far along the workflow a status is: 0 in the start column, 1 in the last column before the end. */
    progressOf(status: string): number {
        const columns = this.columnList.filter((column) => ! column.end);

        return columns.findIndex((column) => column.id === this.columnOf(status).id) / Math.max(1, columns.length - 1);
    }

    /** The position of the status's column, for sorting. */
    positionOf(status: string): number {
        return this.columnList.findIndex((column) => column.id === this.columnOf(status).id);
    }

    isTicketId(id: string): boolean {
        const [prefix, number, ...rest] = id.split('-');

        return prefix === this.prefix && /^[1-9]\d*$/.test(number ?? '') && rest.length === 0;
    }
}
