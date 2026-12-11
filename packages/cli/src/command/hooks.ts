import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { config, type KanbanConfig } from '#src/service/config';
import { ConfigError } from '#src/service/errors';

const CONFIG_FILE = 'kanban.config.json';

/** Uses --config, then KANBAN_CONFIG, then the nearest kanban.config.json going up from here. */
export function loadConfig(file: string | undefined): KanbanConfig {
    const configFile = file ?? process.env.KANBAN_CONFIG ?? nearestConfig(process.cwd());

    if (configFile === undefined) {
        throw new ConfigError(`No ${CONFIG_FILE} found. Use --config <file> or set KANBAN_CONFIG`);
    }

    if (! fs.existsSync(configFile)) {
        throw new ConfigError(`Config file does not exist: ${configFile}`);
    }

    return config(configFile);
}

function nearestConfig(dir: string): string | undefined {
    const file = join(dir, CONFIG_FILE);

    if (fs.existsSync(file)) {
        return file;
    }

    return dirname(dir) === dir ? undefined : nearestConfig(dirname(dir));
}
