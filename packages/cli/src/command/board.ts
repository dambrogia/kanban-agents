import { Command } from '@commander-js/extra-typings';
import { describeBlockers, type Kanban, type TicketMeta, type TicketView } from '@kanban-agents/core';
import { withKanban } from '#src/command/hooks';
import { csv, positiveInt, tags, wholeNumber } from '#src/command/options';
import { printJson, printTable, summary } from '#src/command/output';

const TITLE_LENGTH = 20;

export function board(configFile: () => string | undefined) {
    const run = <T>(fn: (kanban: Kanban) => Promise<T>) => withKanban(configFile(), fn);
    const command = new Command('board').description('Look at boards and take work from them. A board is given by its ID or its prefix');

    command.command('list')
        .description('List the boards, and how much work is in progress on each')
        .action(() => run(async (kanban) => printJson(await kanban.boardSummaries())));

    command.command('view')
        .description('Show the tickets in each column')
        .argument('<board>')
        .option('--rows <n>', 'most tickets to show per column', positiveInt, 10)
        .option('--tag <name:value>', 'only tickets with all of these tags, name:value pairs separated by commas, or repeat the option', tags)
        .option('--table', 'print a table instead')
        .action((id, { rows, tag, table }) => run(async (kanban) => {
            const columns = await kanban.columns(id, { tags: tag });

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

            const board = kanban.board(id);

            if (board.wipLimit !== undefined) {
                console.log(`\nWork in progress: ${await kanban.wip(id)} of ${board.wipLimit}`);
            }
        }));

    command.command('statuses')
        .description('List the statuses, where a ticket can move to from each, and when to choose it')
        .argument('<board>')
        .option('--column <id>', 'only this column')
        .action((id, { column }) => run(async (kanban) => {
            printJson(kanban.board(id).statuses(column).map((status) => ({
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
        }));

    command.command('peek')
        .description('Show the next tickets to work on, without taking them. Several boards are one queue')
        .argument('<boards...>')
        .option('-n, --count <n>', 'how many', positiveInt, 1)
        .option('--status <ids>', 'only these statuses, separated by commas', csv)
        .action((ids, { count, status }) => run(async (kanban) =>
            printJson((await kanban.peek(ids, { statuses: status, count })).map(summary))
        ));

    command.command('pop')
        .description('Take the next ticket, so nobody else gets it. Several boards are one queue. Prints null if there is none')
        .argument('<boards...>')
        .option('--status <ids>', 'only these statuses, separated by commas', csv)
        .option('--max-taken <n>', 'only take one while fewer tickets than this are taken on these boards together. Other pops that share a board with these also use up this room', positiveInt)
        .action((ids, { status, maxTaken }) => run(async (kanban) => {
            const popped = await kanban.pop(ids, { statuses: status, maxTaken });
            printJson(popped === undefined ? null : summary(popped));
        }));

    command.command('stale')
        .description('List tickets that had no activity for too long. With a takenAt, its agent probably died')
        .argument('<board>')
        .action((id) => run(async (kanban) => {
            printJson((await kanban.stale(id)).map(({ ticket, idleMinutes, limitMinutes }) => ({
                id: ticket.id,
                title: ticket.title,
                status: ticket.status,
                assignees: ticket.assignees,
                takenAt: ticket.takenAt,
                idleMinutes: Math.floor(idleMinutes),
                limitMinutes,
            })));
        }));

    command.command('activity')
        .description('Show the latest takes, moves and releases on the board, newest last')
        .argument('<board>')
        .option('-n, --count <n>', 'how many', positiveInt, 20)
        .option('--minutes <n>', 'only from the last n minutes', positiveInt)
        .action((id, { count, minutes }) => run(async (kanban) => printJson(await kanban.activity(id, {
            last: count,
            since: minutes === undefined ? undefined : new Date(Date.now() - minutes * 60_000),
        }))));

    command.command('health')
        .description('Check that work gets done. Exits with code 6 if there is a problem')
        .argument('<board>')
        .option('--minutes <n>', 'how far back to look, longer than the time between two pulls', positiveInt, 60)
        .option('--min-pulled <n>', 'tickets that should be pulled in that time, if any were waiting', wholeNumber, 1)
        .option('--min-taken <n>', 'with this many tickets taken, the board is busy enough without new pulls', positiveInt)
        .action((id, options) => run(async (kanban) => {
            const health = await kanban.health(id, options);
            printJson(health);

            if (! health.healthy) {
                process.exitCode = 6;
            }
        }));

    command.command('blocked')
        .description('Show the blocked tickets and what blocks them')
        .argument('<board>')
        .option('--table', 'print a table instead')
        .action((id, { table }) => run(async (kanban) => {
            const tickets = await kanban.blocked(id);

            if (! table) {
                printJson(tickets.map(({ ticket, blockers }) => ({
                    id: ticket.id,
                    blockedBy: blockers.filter((blocker) => blocker.blocking),
                })));
                return;
            }

            printTable(['Ticket', 'Blocked by'], tickets.map(({ ticket, blockers }) => [ticket.id, describeBlockers(blockers)]));
        }));

    command.command('archive')
        .description('Archive finished tickets that had no activity for a while. They stay readable and searchable')
        .argument('[board]', 'all boards when left out')
        .option('--days <n>', 'days without activity', positiveInt, 30)
        .action((id, { days }) => run(async (kanban) => {
            printJson((await kanban.archive(id === undefined ? undefined : [id], days)).map((ticket) => ({
                id: ticket.id,
                updatedAt: ticket.updatedAt,
                archivedAt: ticket.archivedAt,
            })));
        }));

    return command;
}

function cell({ ticket, finished, blocked }: TicketView<TicketMeta>): string {
    const title = [...ticket.title];
    const short = title.length > TITLE_LENGTH ? `${title.slice(0, TITLE_LENGTH).join('')}…` : title.join('');
    const marks = [
        ticket.status,
        ...(ticket.takenAt === null ? [] : ['taken']),
        ...(Date.parse(ticket.waitUntil ?? '') > Date.now() ? ['delayed'] : []),
        ...(! finished && blocked ? ['blocked'] : []),
    ];

    return `${ticket.id} ${short} (${marks.join(', ')})`;
}
