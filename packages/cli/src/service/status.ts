import type { Column } from '#src/service/column';
import type { StatusConfig } from '#src/service/config';
import { childLinks } from '#src/service/file-structure';
import type { Ticket } from '#src/service/ticket';

export class Status {
    public readonly id: string;
    public readonly label: string;
    public readonly column: Column;
    /** For tickets that wait here. */
    public readonly staleAfterMinutes: number | null;
    /** For tickets that someone took. */
    public readonly takenStaleAfterMinutes: number | null;
    /** False when people do the work here, so the queue doesn't offer these tickets. */
    public readonly queued: boolean;
    public readonly loopingAfterVisits: number | undefined;
    public readonly delayMinutes: number | undefined;
    /** Statuses a ticket can move to from this one, with when to choose each. */
    public readonly edges: Readonly<Record<string, string>>;

    constructor(column: Column, config: StatusConfig) {
        this.column = column;
        this.id = config.id;
        this.label = config.label;
        this.staleAfterMinutes = config.staleAfterMinutes;
        this.takenStaleAfterMinutes = config.takenStaleAfterMinutes;
        this.queued = config.queued ?? true;
        this.loopingAfterVisits = config.loopingAfterVisits;
        this.delayMinutes = config.delayMinutes;
        this.edges = config.edges;
    }

    get path(): string {
        const board = this.column.board;
        return board.files.status({ board: board.id, column: this.column.id, status: this.id });
    }

    /** Highest priority (lowest number) first, then oldest. */
    tickets(): Ticket[] {
        return childLinks(this.path)
            .map((id) => this.column.board.findActive(id))
            // a link can briefly lag behind the meta while a ticket is moving
            .filter((ticket) => ticket !== undefined)
            .filter((ticket) => ticket.status === this.id)
            .sort((a, b) => a.meta.priority - b.meta.priority || a.number - b.number);
    }
}
