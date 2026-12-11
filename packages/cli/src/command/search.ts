import { Command, InvalidArgumentError } from '@commander-js/extra-typings';
import { loadConfig } from '#src/command/hooks';
import { csv, positiveInt } from '#src/command/options';
import { printJson } from '#src/command/output';
import { Board } from '#src/service/board';
import { buildIndex, search as searchBoard, terms } from '#src/service/search';
import { keyword } from '#src/service/ticket-meta';

export function search(configFile: () => string | undefined) {
    const boards = (ids: string[] | undefined) => {
        const config = loadConfig(configFile());
        return ids === undefined ? Board.all(config) : ids.map((id) => Board.find(id, config));
    };

    const command = new Command('search')
        .description('Find tickets by keyword, newest first per board. Includes the archive')
        .option('-k, --keyword <keyword>', 'the whole keyword. Repeat it to find tickets with any of them', keywords)
        .option('--board <boards>', 'only these boards, separated by commas', csv)
        .option('-n, --count <n>', 'most tickets to show per board (default: 20)', positiveInt)
        .action(({ keyword, board, count = 20 }, command) => {
            if (keyword === undefined || keyword.length === 0) {
                return command.error("error: give at least one keyword with -k. 'kanban search terms' lists them");
            }

            printJson(Object.fromEntries(boards(board).map((board) => {
                const { total, tickets } = searchBoard(board, keyword, count);

                return [board.prefix, {
                    total,
                    tickets: tickets.map((ticket) => ({
                        id: ticket.id,
                        title: ticket.meta.title,
                        status: ticket.status,
                        keywords: ticket.meta.keywords,
                        archived: ticket.archived,
                        path: ticket.contentPath,
                    })),
                }];
            })));
        });

    // these share --board and -n with search itself, which is the one that gets to parse them
    const shared = () => command.opts();

    command.command('terms')
        .description('List the keywords in use, most used first')
        .argument('[text]', 'only keywords that contain this')
        .option('--board <boards>', 'only these boards, separated by commas', csv)
        .option('-n, --count <n>', 'how many (default: 100)', positiveInt)
        .action((text) => {
            const { board, count = 100 } = shared();
            const found = terms(boards(board), text?.trim().toLowerCase());
            printJson({ total: found.length, terms: found.slice(0, count) });
        });

    command.command('build')
        .description('Build the search index again from every ticket. Slow, and only needed after an import or if it is wrong')
        .option('--board <boards>', 'only these boards, separated by commas', csv)
        .action(() => printJson(Object.fromEntries(boards(shared().board).map((board) => [
            board.prefix,
            buildIndex(board, (done, total) => console.error(`${board.prefix}: ${done} of ${total} tickets`)),
        ]))));

    return command;
}

function keywords(value: string, previous: string[] = []): string[] {
    const found = csv(value).map((item) => {
        const result = keyword.safeParse(item);

        if (! result.success) {
            throw new InvalidArgumentError(`"${item}" ${result.error.issues[0]?.message}.`);
        }

        return result.data;
    });

    return [...previous, ...found];
}
