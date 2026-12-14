#!/usr/bin/env node
import { createRequire } from 'node:module';
import { Command } from '@commander-js/extra-typings';
import { loadConfig } from '#src/config';
import { ConfigError, KanbanError } from '#src/errors';
import { allRecords } from '#src/state';
import { supervise } from '#src/supervise';
import { tick } from '#src/tick';

const packageJson = createRequire(import.meta.url)('../../package.json');

const program = new Command('kanban-dispatch')
    .description(packageJson.description)
    .option('-c, --config <file>', 'the dispatch config (default: KANBAN_DISPATCH_CONFIG, then the nearest kanban-dispatch.json)')
    .version(packageJson.version);

const config = () => loadConfig(program.opts().config);
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

program.command('tick')
    .description('Recover crashed runs, then start a run for every ticket the groups have room for. Meant for cron, every minute')
    .option('--wait', 'wait for the runs to finish, instead of leaving them in the background')
    .action(async ({ wait }) => print(await tick(config(), { wait: wait ?? false })));

program.command('runs')
    .description('Show the runs in progress, failed attempts and kept conflict worktrees')
    .action(() => print(allRecords(config())));

program.command('supervise', { hidden: true })
    .description('Run one ticket. Started by tick')
    .argument('<ticket>')
    .requiredOption('--run <id>')
    .action(async (ticket, { run }) => print({ ticket, outcome: await supervise(config(), ticket, run) }));

try {
    await program.parseAsync();
} catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : error}`);
    process.exitCode = error instanceof ConfigError ? 4 : error instanceof KanbanError ? error.code : 1;
}
