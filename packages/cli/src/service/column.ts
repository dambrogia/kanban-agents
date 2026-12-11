import type { Board } from '#src/service/board';
import type { ColumnConfig } from '#src/service/config';
import { Status } from '#src/service/status';
import type { Ticket } from '#src/service/ticket';

export class Column {
    public readonly id: string;
    public readonly label: string;
    public readonly board: Board;
    public readonly start: boolean;
    public readonly end: boolean;
    public readonly countsTowardWip: boolean;

    private config: ColumnConfig;

    constructor(board: Board, config: ColumnConfig) {
        this.board = board;
        this.config = config;
        this.id = config.id;
        this.label = config.label;
        this.start = config.start ?? false;
        this.end = config.end ?? false;
        this.countsTowardWip = ! this.start && ! this.end && config.countsTowardWip !== false;
    }

    statuses(): Status[] {
        return Object.values(this.config.statuses).map((status) => new Status(this, status));
    }

    tickets(): Ticket[] {
        return this.statuses().flatMap((status) => status.tickets());
    }
}
