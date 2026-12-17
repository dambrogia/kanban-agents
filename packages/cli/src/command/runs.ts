import { Command, InvalidArgumentError } from '@commander-js/extra-typings';
import { RUN_OUTCOME_VALUES, type KanbanClient } from '@kanban-agents/client';
import { withClient } from '#src/command/hooks';
import { positiveInt } from '#src/command/options';
import { printJson } from '#src/command/output';

const print = (fn: (client: KanbanClient) => Promise<unknown>) => withClient(async (client) => printJson(await fn(client)));

/** The runs dispatchers made, with their time, outcome, tokens and cost. For the owner. */
export function runs() {
    const command = new Command('runs').description('The runs dispatchers made, with their time, outcome, tokens and cost. For the owner');

    command.command('list')
        .description('The runs, oldest first, as JSON')
        .option('--board <id>')
        .option('--ticket <id>')
        .option('--status <id>', 'the status the run started in')
        .option('--outcome <outcome>', `one of ${RUN_OUTCOME_VALUES.join(', ')}`, (value) => {
            if (! (RUN_OUTCOME_VALUES as readonly string[]).includes(value)) {
                throw new InvalidArgumentError(`Must be one of ${RUN_OUTCOME_VALUES.join(', ')}.`);
            }

            return value as (typeof RUN_OUTCOME_VALUES)[number];
        })
        .option('--since <time>', 'started at or after this time, such as 2026-01-31T00:00:00Z')
        .option('--until <time>', 'started before this time')
        .option('--open', 'only runs that have no end')
        .option('--after <run>', 'only runs after this one: the last of the page before')
        .option('--limit <n>', 'at most this many (default 100)', positiveInt)
        .action((options) => print((client) => client.runs.list(options)));

    command.command('view')
        .description('One run, with the models it used')
        .argument('<id>')
        .action((id) => print((client) => client.runs.get(id)));

    return command;
}
