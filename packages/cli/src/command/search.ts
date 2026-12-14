import { Command } from '@commander-js/extra-typings';
import { withKanban } from '#src/command/hooks';
import { csv, positiveInt } from '#src/command/options';
import { printJson } from '#src/command/output';

export function search(configFile: () => string | undefined) {
    return new Command('search')
        .description('Find tickets by the words in their title, markdown, tag values and text attachments, best match first. Includes archived tickets')
        .argument('<query...>', 'words and "phrases" that all have to match, and -words that must not')
        .option('--board <boards>', 'only these boards, separated by commas', csv)
        .option('-n, --count <n>', 'most tickets to show', positiveInt, 20)
        .option('--no-archived', 'leave out archived tickets')
        .action((query, { board, count, archived }) => withKanban(configFile(), async (kanban) => {
            printJson(await kanban.search(query.join(' '), { boards: board, limit: count, archived }));
        }));
}
