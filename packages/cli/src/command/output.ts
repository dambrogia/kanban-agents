import type { Ticket } from '#src/service/ticket';

export function printJson(value: unknown): void {
    console.log(JSON.stringify(value, null, 2));
}

/** The meta and where to find the content, which is too big to include. */
export function summary(ticket: Ticket) {
    return {
        ...ticket.meta,
        column: ticket.board.columnOf(ticket.status).id,
        blocked: ticket.isBlocked(),
        looping: ticket.isLooping(),
        archived: ticket.archived,
        path: ticket.contentPath,
    };
}

/** An aligned markdown table. */
export function printTable(header: string[], rows: string[][]): void {
    const cells = [header, ...rows].map((row) => row.map((cell) => cell.replace(/\s+/g, ' ').replaceAll('|', '\\|')));
    const widths = header.map((_, column) => Math.max(3, ...cells.map((row) => row[column]?.length ?? 0)));
    const line = (row: string[]) => `| ${widths.map((width, column) => (row[column] ?? '').padEnd(width)).join(' | ')} |`;
    const [head, ...body] = cells;

    console.log([line(head!), line(widths.map((width) => '-'.repeat(width))), ...body.map(line)].join('\n'));
}
