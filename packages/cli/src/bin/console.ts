#!/usr/bin/env node
import { createRequire } from 'node:module';
import { Command } from '@commander-js/extra-typings';
import { ApiError } from '@kanban-agents/client';
import commands from '#src/command/index';

const packageJson = createRequire(import.meta.url)('../../package.json');

const program = new Command('kanban')
    .description(packageJson.description)
    .version(packageJson.version)
    .addHelpText('after', `
The server is KANBAN_URL with KANBAN_TOKEN, or "url" and "token" in ~/.config/kanban/client.json.

Exit codes: 1 general, 2 move not allowed, 3 not found, 4 invalid or missing config, 5 changed by someone else,
6 unhealthy board, 7 not allowed for your token, 8 over a size limit`);

commands.forEach((command) => program.addCommand(command()));

try {
    await program.parseAsync();
} catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : error}`);
    // a backup config that is wrong or missing is a config error, as the server's is
    process.exitCode = error instanceof ApiError ? error.code : error instanceof Error && error.name === 'BackupConfigError' ? 4 : 1;
}
