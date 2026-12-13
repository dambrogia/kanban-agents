import { Command } from '@commander-js/extra-typings';
import { loadConfig } from '#src/command/hooks';
import { csv, positiveInt, tags, wholeNumber } from '#src/command/options';
import { printJson, printTable, summary } from '#src/command/output';
import { Board } from '#src/service/board';
import type { Column } from '#src/service/column';
import { popFrom, queueOf } from '#src/service/queue';
import { describeBlockers, type Ticket } from '#src/service/ticket';

const TITLE_LENGTH = 20;

export function board(configFile: () => string | undefined) {
    const find = (id: string) => Board.find(id, loadConfig(configFile()));
    const command = new Command('board').description('Look at boards and take work from them. A board is given by its ID or its prefix');

    command.command('list')
        .description('List the boards, and how much work is in progress on each')
        .action(() => printJson(
            Board.all(loadConfig(configFile())).map((board) => ({
                id: board.id,
                prefix: board.prefix,
                label: board.label,
                wip: board.wip(),
                wipLimit: board.wipLimit ?? null,
                workflow: board.workflow ?? null,
            }))
        ));

    command.command('view')
        .description('Show the tickets in each column')
        .argument('<board>')
        .option('--rows <n>', 'most tickets to show per column', positiveInt, 10)
        .option('--tag <name:value>', 'only tickets with all of these tags, name:value pairs separated by commas, or repeat the option', tags)
        .option('--table', 'print a table instead')
        .action((id, { rows, tag, table }) => {
            const board = find(id);
            const columns = board.columns().map((column) => ({
                column,
                tickets: inViewOrder(column).filter((ticket) => tag === undefined || ticket.hasTags(tag)),
            }));

            if (! table) {
                printJson(columns.map(({ column, tickets }) => ({
                    id: column.id,
                    label: column.label,
                    total: tickets.length,
                    tickets: tickets.slice(0, rows).map(summary),
                })));
                return;
            }

            const cells = columns.map(({ tickets }) => [
                ...tickets.slice(0, rows).map(cell),
                ...(tickets.length > rows ? [`+${tickets.length - rows} more`] : []),
            ]);
            const height = Math.max(...cells.map((column) => column.length));

            printTable(
                columns.map(({ column }) => column.label),
                Array.from({ length: height }, (_, row) => cells.map((column) => column[row] ?? ''))
            );

            if (board.wipLimit !== undefined) {
                console.log(`\nWork in progress: ${board.wip()} of ${board.wipLimit}`);
            }
        });

    command.command('statuses')
        .description('List the statuses, where a ticket can move to from each, and when to choose it')
        .argument('<board>')
        .option('--column <id>', 'only this column')
        .action((id, { column }) => {
            const board = find(id);
            const columns = column === undefined ? board.columns() : [board.column(column)];

            printJson(columns.flatMap((column) => column.statuses()).map((status) => ({
                id: status.id,
                label: status.label,
                column: status.column.id,
                start: status.column.start,
                end: status.column.end,
                staleAfterMinutes: status.staleAfterMinutes,
                takenStaleAfterMinutes: status.takenStaleAfterMinutes,
                queued: status.queued,
                loopingAfterVisits: status.loopingAfterVisits ?? null,
                delayMinutes: status.delayMinutes ?? null,
                edges: status.edges,
            })));
        });

    command.command('peek')
        .description('Show the next tickets to work on, without taking them. Several boards are one queue')
        .argument('<boards...>')
        .option('-n, --count <n>', 'how many', positiveInt, 1)
        .option('--status <ids>', 'only these statuses, separated by commas', csv)
        .action((ids, { count, status }) => printJson(queueOf(ids.map(find), status).slice(0, count).map(summary)));

    command.command('pop')
        .description('Take the next ticket, so nobody else gets it. Several boards are one queue. Prints null if there is none')
        .argument('<boards...>')
        .option('--status <ids>', 'only these statuses, separated by commas', csv)
        .option('--max-taken <n>', 'only take one while fewer tickets than this are taken on these boards together. Other pops that share a board with these also use up this room', positiveInt)
        .action((ids, { status, maxTaken }) => {
            const ticket = popFrom(ids.map(find), { statuses: status, maxTaken });
            printJson(ticket === undefined ? null : summary(ticket));
        });

    command.command('stale')
        .description('List tickets that had no activity for too long. With a takenAt, its agent probably died')
        .argument('<board>')
        .action((id) => {
            printJson(find(id).stale().map(({ ticket, idleMinutes, limitMinutes }) => ({
                id: ticket.id,
                title: ticket.meta.title,
                status: ticket.status,
                assignees: ticket.meta.assignees,
                takenAt: ticket.meta.takenAt,
                idleMinutes: Math.floor(idleMinutes),
                limitMinutes,
            })));
        });

    command.command('activity')
        .description('Show the latest takes, moves and releases on the board, newest last')
        .argument('<board>')
        .option('-n, --count <n>', 'how many', positiveInt, 20)
        .option('--minutes <n>', 'only from the last n minutes', positiveInt)
        .action((id, { count, minutes }) => printJson(find(id).activity({
            last: count,
            since: minutes === undefined ? undefined : new Date(Date.now() - minutes * 60_000),
        })));

    command.command('health')
        .description('Check that work gets done. Exits with code 6 if there is a problem')
        .argument('<board>')
        .option('--minutes <n>', 'how far back to look, longer than the time between two pulls', positiveInt, 60)
        .option('--min-pulled <n>', 'tickets that should be pulled in that time, if any were waiting', wholeNumber, 1)
        .option('--min-taken <n>', 'with this many tickets taken, the board is busy enough without new pulls', positiveInt)
        .action((id, options) => {
            const health = find(id).health(options);
            printJson(health);

            if (! health.healthy) {
                process.exitCode = 6;
            }
        });

    command.command('blocked')
        .description('Show the blocked tickets and what blocks them')
        .argument('<board>')
        .option('--table', 'print a table instead')
        .action((id, { table }) => {
            const tickets = find(id).blocked();

            if (! table) {
                printJson(tickets.map((ticket) => ({
                    id: ticket.id,
                    blockedBy: ticket.blockers().filter((blocker) => blocker.blocking),
                })));
                return;
            }

            printTable(['Ticket', 'Blocked by'], tickets.map((ticket) => [ticket.id, describeBlockers(ticket.blockers())]));
        });

    command.command('archive')
        .description('Archive finished tickets that had no activity for a while. Prints where they went')
        .argument('[board]', 'all boards when left out')
        .option('--days <n>', 'days without activity', positiveInt, 30)
        .action((id, { days }) => {
            const boards = id === undefined ? Board.all(loadConfig(configFile())) : [find(id)];

            printJson(boards.flatMap((board) => board.archive(days)).map((ticket) => ({
                id: ticket.id,
                updatedAt: ticket.meta.updatedAt,
                path: ticket.path,
            })));
        });

    command.command('repair')
        .description('Fix status folders that no longer match the tickets. Prints the tickets it fixed')
        .argument('<board>')
        .action((id) => printJson(find(id).repair()));

    return command;
}

/** Next to work on first, except that finished tickets show the latest first. */
function inViewOrder(column: Column): Ticket[] {
    return column.tickets().sort((a, b) => column.end
        ? b.meta.updatedAt.localeCompare(a.meta.updatedAt)
        : a.meta.priority - b.meta.priority || a.number - b.number);
}

function cell(ticket: Ticket): string {
    const title = [...ticket.meta.title];
    const short = title.length > TITLE_LENGTH ? `${title.slice(0, TITLE_LENGTH).join('')}…` : title.join('');
    const marks = [
        ticket.status,
        ...(ticket.meta.takenAt === null ? [] : ['taken']),
        ...(ticket.isDelayed() ? ['delayed'] : []),
        ...(! ticket.isFinished() && ticket.isBlocked() ? ['blocked'] : []),
    ];

    return `${ticket.id} ${short} (${marks.join(', ')})`;
}
