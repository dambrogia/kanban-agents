// src/bin/console.ts
import {Command} from 'commander';
import commands from '#src/command/index';
import {createRequire} from 'node:module';
import { loadConfig } from '#src/command/hooks';

(async function () {
    const require = createRequire(import.meta.url);
    const packageJson = require('../../package.json');

    const program = (new Command())
        .description(packageJson.description)
        .option('-c, --config <config>', 'kanban json config file', false)
        .hook('preAction', loadConfig)
        .version(packageJson.version);

    commands.forEach((cmd: Command) => program.addCommand(cmd));

    await program.parseAsync();
})();
