import type { TicketMeta, TicketView } from '@kanban-agents/core';

export function printJson(value: unknown): void {
    console.log(JSON.stringify(value, null, 2));
}

/** The ticket without its markdown, which is too big to include, and what the rules say about it. */
export function summary({ ticket, column, blocked, looping }: TicketView<TicketMeta>) {
    const { visits: _visits, ...meta } = ticket;
    // single tickets come with their markdown, lists without
    const { content: _content, ...shown } = meta as typeof meta & { content?: string };

    return { ...shown, column, blocked, looping, archived: ticket.archivedAt !== null };
}

/** An aligned markdown table. */
export function printTable(header: string[], rows: string[][]): void {
    const cells = [header, ...rows].map((row) => row.map((cell) => cell.replace(/\s+/g, ' ').replaceAll('|', '\\|')));
    const widths = header.map((_, column) => Math.max(3, ...cells.map((row) => row[column]?.length ?? 0)));
    const line = (row: string[]) => `| ${widths.map((width, column) => (row[column] ?? '').padEnd(width)).join(' | ')} |`;
    const [head, ...body] = cells;

    console.log([line(head!), line(widths.map((width) => '-'.repeat(width))), ...body.map(line)].join('\n'));
}
