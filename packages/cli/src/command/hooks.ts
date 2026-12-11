import { config } from '#src/service/config';
import { Command } from 'commander';
import * as fs from 'node:fs';

export async function loadConfig(thisCommand: Command, actionCommand: Command) {
    const configFile = thisCommand.opts().config;

    if (configFile === false) {
        throw Error('Missing config file provided. Use --config <file>');
    }

    if (! fs.existsSync(configFile)) {
        throw Error('Config file does not exist: ' + configFile);
    }

    // take the file and set as the config value into the command
    actionCommand.setOptionValue('config', config(configFile));
}
