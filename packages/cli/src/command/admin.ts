import { readFileSync } from 'node:fs';
import { Command, InvalidArgumentError } from '@commander-js/extra-typings';
import { ApiError, type KanbanClient } from '@kanban-agents/client';
import { withClient } from '#src/command/hooks';
import { csv, positiveInt } from '#src/command/options';
import { printJson } from '#src/command/output';

const print = (fn: (client: KanbanClient) => Promise<unknown>) => withClient(async (client) => printJson(await fn(client)));

/** The board config on the server. For the owner. */
export function config() {
    const command = new Command('config').description('The board config on the server. For the owner');

    command.command('apply')
        .description('Check a config file and make it the one the server uses. Refused if a ticket is on a board or in a status it drops')
        .argument('<file>')
        .action((file) => print((client) => client.admin.applyConfig(readConfig(file))));

    command.command('show')
        .description('The config the server uses, with its version')
        .action(() => print((client) => client.admin.config()));

    return command;
}

/** Tokens for the API. For the owner. */
export function token() {
    const command = new Command('token').description('Tokens for the API. For the owner. Agent tokens come from dispatchers');

    command.command('create')
        .description('Create a token for the owner or a dispatcher. Prints its secret, which is not shown again')
        .argument('<name>', 'the author of everything done with it, e.g. dispatch-dev')
        .requiredOption('--role <role>', 'human or dispatcher', (value) => {
            if (value !== 'human' && value !== 'dispatcher') {
                throw new InvalidArgumentError('Must be human or dispatcher.');
            }

            return value;
        })
        .option('--days <n>', 'when it expires (default: never)', positiveInt)
        .option('--boards <ids>', 'a dispatcher: only change tickets on these boards, comma-separated (default: every board)', csv)
        .action((name, { role, days, boards }) => print((client) => client.admin.createToken({ name, role, days, boards })));

    command.command('list')
        .description('Every token, newest first, without secrets')
        .action(() => print((client) => client.admin.tokens()));

    command.command('revoke')
        .description('Revoke a token by its ID')
        .argument('<id>')
        .action((id) => print((client) => client.admin.revokeToken(id)));

    return command;
}

export function whoami() {
    return new Command('whoami').description('The name, role and scope of your token').action(() => print((client) => client.whoami()));
}

/** The config file as JSON. A file that can't be read or parsed is a config error, exit code 4. */
function readConfig(file: string): unknown {
    try {
        return JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
        throw new ApiError(0, { error: 'ConfigError', message: `Could not read ${file}: ${error instanceof Error ? error.message : error}`, code: 4 });
    }
}
