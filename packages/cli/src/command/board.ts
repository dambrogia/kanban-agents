import { Command } from '@commander-js/extra-typings';
import type { KanbanClient, TicketSummary } from '@kanban-agents/client';
import { withClient } from '#src/command/hooks';
import { csv, positiveInt, tags, wholeNumber } from '#src/command/options';
import { describeBlockers, printJson, printTable } from '#src/command/output';

const TITLE_LENGTH = 20;

export function board() {
    const print = (fn: (client: KanbanClient) => Promise<unknown>) => withClient(async (client) => printJson(await fn(client)));
    const command = new Command('board').description('Look at boards. A board is given by its ID or its prefix');

    command.command('list')
        .description('List the boards, and how much work is in progress on each')
        .action(() => print((client) => client.boards()));

    command.command('view')
        .description('Show the tickets in each column')
        .argument('<board>')
        .option('--rows <n>', 'most tickets to show per column', positiveInt, 10)
        .option('--tag <name:value>', 'only tickets with all of these tags, name:value pairs separated by commas, or repeat the option', tags)
        .option('--table', 'print a table instead')
        .action((id, { rows, tag, table }) => withClient(async (client) => {
            const columns = await client.columns(id, tag);

            if (! table) {
                printJson(columns.map(({ start: _start, end: _end, tickets, ...column }) => ({ ...column, tickets: tickets.slice(0, rows) })));
                return;
            }

            const cells = columns.map(({ tickets, end }) => [
                ...tickets.slice(0, rows).map((ticket) => cell(ticket, end)),
                ...(tickets.length > rows ? [`+${tickets.length - rows} more`] : []),
            ]);
            const height = Math.max(...cells.map((column) => column.length));

            printTable(
                columns.map((column) => column.label),
                Array.from({ length: height }, (_, row) => cells.map((column) => column[row] ?? ''))
            );

            const { wip, wipLimit } = await client.board(id);

            if (wipLimit !== null) {
                console.log(`\nWork in progress: ${wip} of ${wipLimit}`);
            }
        }));

    command.command('statuses')
        .description('List the statuses, where a ticket can move to from each, and when to choose it')
        .argument('<board>')
        .option('--column <id>', 'only this column')
        .action((id, { column }) => print((client) => client.statuses(id, column)));

    command.command('peek')
        .description('Show the next tickets to work on, without taking them. Several boards are one queue')
        .argument('<boards...>')
        .option('-n, --count <n>', 'how many', positiveInt, 1)
        .option('--status <ids>', 'only these statuses, separated by commas', csv)
        .action((ids, { count, status }) => print((client) => client.peek(ids, { statuses: status, count })));

    command.command('stale')
        .description('List tickets that had no activity for too long. With a takenAt, its agent probably died')
        .argument('<board>')
        .action((id) => print((client) => client.stale(id)));

    command.command('activity')
        .description('Show the latest takes, moves and releases on the board, newest last')
        .argument('<board>')
        .option('-n, --count <n>', 'how many', positiveInt, 20)
        .option('--minutes <n>', 'only from the last n minutes', positiveInt)
        .action((id, { count, minutes }) => print((client) => client.activity(id, { last: count, minutes })));

    command.command('health')
        .description('Check that work gets done. Exits with code 6 if there is a problem')
        .argument('<board>')
        .option('--minutes <n>', 'how far back to look, longer than the time between two pulls', positiveInt, 60)
        .option('--min-pulled <n>', 'tickets that should be pulled in that time, if any were waiting', wholeNumber, 1)
        .option('--min-taken <n>', 'with this many tickets taken, the board is busy enough without new pulls', positiveInt)
        .action((id, options) => withClient(async (client) => {
            const health = await client.health(id, options);
            printJson(health);

            if (! health.healthy) {
                process.exitCode = 6;
            }
        }));

    command.command('blocked')
        .description('Show the blocked tickets and what blocks them')
        .argument('<board>')
        .option('--table', 'print a table instead')
        .action((id, { table }) => withClient(async (client) => {
            const blocked = await client.blocked(id);

            if (! table) {
                printJson(blocked);
                return;
            }

            printTable(['Ticket', 'Blocked by'], blocked.map((found) => [found.id, describeBlockers(found.blockedBy)]));
        }));

    command.command('archive')
        .description('Archive finished tickets that had no activity for a while. They stay readable and searchable. Only for the owner')
        .argument('[board]', 'all boards when left out')
        .option('--days <n>', 'days without activity', positiveInt, 30)
        .action((id, { days }) => print((client) => client.admin.archive({ boards: id === undefined ? undefined : [id], days })));

    return command;
}

function cell(ticket: TicketSummary, finished: boolean): string {
    const title = [...ticket.title];
    const short = title.length > TITLE_LENGTH ? `${title.slice(0, TITLE_LENGTH).join('')}…` : title.join('');
    const marks = [
        ticket.status,
        ...(ticket.takenAt === null ? [] : ['taken']),
        ...(Date.parse(ticket.waitUntil ?? '') > Date.now() ? ['delayed'] : []),
        ...(! finished && ticket.blocked ? ['blocked'] : []),
    ];

    return `${ticket.id} ${short} (${marks.join(', ')})`;
}
