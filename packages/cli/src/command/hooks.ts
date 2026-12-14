import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ConfigError, Kanban, validateConfig } from '@kanban-agents/core';
import { openStorage } from '@kanban-agents/store';

const CONFIG_FILE = 'kanban.config.json';

/**
 * Runs fn with the boards of the config file: --config, then KANBAN_CONFIG, then the nearest kanban.config.json
 * going up from here. The database is KANBAN_DATABASE, or kanban.db in the config's root folder.
 */
export async function withKanban<T>(file: string | undefined, fn: (kanban: Kanban) => Promise<T>): Promise<T> {
    const { config, database } = loadConfig(file);
    const storage = openStorage(database);

    try {
        return await fn(new Kanban(storage, config));
    } finally {
        await storage.close();
    }
}

export function loadConfig(file: string | undefined) {
    const configFile = file ?? process.env.KANBAN_CONFIG ?? nearestConfig(process.cwd());

    if (configFile === undefined) {
        throw new ConfigError(`No ${CONFIG_FILE} found. Use --config <file> or set KANBAN_CONFIG`);
    }

    if (! fs.existsSync(configFile)) {
        throw new ConfigError(`Config file does not exist: ${configFile}`);
    }

    try {
        const { root, ...boards } = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        const database = process.env.KANBAN_DATABASE
            // agents run from different directories but have to share one database
            ?? (typeof root === 'string' ? join(resolve(dirname(configFile), root), 'kanban.db') : undefined);

        if (database === undefined) {
            throw new ConfigError('needs "root", the folder for kanban.db, unless KANBAN_DATABASE is set');
        }

        return { config: validateConfig(boards), database };
    } catch (error) {
        throw new ConfigError(`Invalid config file ${configFile}:\n${error instanceof Error ? error.message : error}`, { cause: error });
    }
}

function nearestConfig(dir: string): string | undefined {
    const file = join(dir, CONFIG_FILE);

    if (fs.existsSync(file)) {
        return file;
    }

    return dirname(dir) === dir ? undefined : nearestConfig(dirname(dir));
}
