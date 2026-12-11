#!/usr/bin/env node
import { createRequire } from 'node:module';
import { Command } from '@commander-js/extra-typings';
import commands from '#src/command/index';
import { BlockedError, ConfigError, ConflictError, MoveError, NotFoundError, WipLimitError } from '#src/service/errors';

const packageJson = createRequire(import.meta.url)('../../package.json');

const program = new Command('kanban')
    .description(packageJson.description)
    .option('-c, --config <config>', 'kanban json config file (default: KANBAN_CONFIG, then the nearest kanban.config.json)')
    .version(packageJson.version)
    .addHelpText('after', '\nExit codes: 1 general, 2 move not allowed, 3 not found, 4 invalid config, 5 changed by someone else, 6 unhealthy board');

commands.forEach((command) => program.addCommand(command(() => program.opts().config)));

try {
    await program.parseAsync();
} catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : error}`);
    process.exitCode = exitCode(error);
}

function exitCode(error: unknown): number {
    if (error instanceof MoveError || error instanceof BlockedError || error instanceof WipLimitError) return 2;
    if (error instanceof NotFoundError) return 3;
    if (error instanceof ConfigError) return 4;
    if (error instanceof ConflictError) return 5;

    return 1;
}
