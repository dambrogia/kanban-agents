import { Command } from '@commander-js/extra-typings';
import { withClient } from '#src/command/hooks';
import { csv, positiveInt } from '#src/command/options';
import { printJson } from '#src/command/output';

export function search() {
    return new Command('search')
        .description('Find tickets by the words in their title, markdown, tag values and text attachments, best match first. Includes archived tickets')
        .argument('<query...>', 'words and "phrases" that all have to match, and -words that must not')
        .option('--board <boards>', 'only these boards, separated by commas', csv)
        .option('-n, --count <n>', 'most tickets to show', positiveInt, 20)
        .option('--no-archived', 'leave out archived tickets')
        .action((query, { board, count, archived }) => withClient(async (client) => {
            printJson(await client.search(query.join(' '), { boards: board, limit: count, archived }));
        }));
}
