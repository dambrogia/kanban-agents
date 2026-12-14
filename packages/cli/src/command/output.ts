export function printJson(value: unknown): void {
    console.log(JSON.stringify(value, null, 2));
}

/** An aligned markdown table. */
export function printTable(header: string[], rows: string[][]): void {
    const cells = [header, ...rows].map((row) => row.map((cell) => cell.replace(/\s+/g, ' ').replaceAll('|', '\\|')));
    const widths = header.map((_, column) => Math.max(3, ...cells.map((row) => row[column]?.length ?? 0)));
    const line = (row: string[]) => `| ${widths.map((width, column) => (row[column] ?? '').padEnd(width)).join(' | ')} |`;
    const [head, ...body] = cells;

    console.log([line(head!), line(widths.map((width) => '-'.repeat(width))), ...body.map(line)].join('\n'));
}

/** "DEV-4, waiting on the owner": what the open blockers are. */
export function describeBlockers(blockers: { ticket?: string | undefined; reason?: string | undefined; blocking: boolean }[]): string {
    return blockers.filter((blocker) => blocker.blocking).map((blocker) => blocker.ticket ?? blocker.reason).join(', ');
}
