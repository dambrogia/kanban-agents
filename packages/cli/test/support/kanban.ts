import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { Kanban, validateConfig } from '@kanban-agents/core';
import { SqliteStorage } from '@kanban-agents/store';

/** A fresh copy of the example config, as JSON to change. */
export const exampleConfig = () => JSON.parse(
    fs.readFileSync(new URL('../../../core/example.config.json', import.meta.url), 'utf8')
);

/** A folder that is removed after the test. KANBAN_TEST_DIR tests another filesystem. */
export function tempDir(): string {
    const dir = fs.mkdtempSync(join(process.env.KANBAN_TEST_DIR ?? tmpdir(), 'kanban-test-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/**
 * Boards on a sqlite file in a temp folder, from the example config after change(). The config file has the
 * same boards, with root pointing at the database's folder, so the CLI and other processes share them.
 */
export function tempKanban(change: (config: ReturnType<typeof exampleConfig>) => void = () => {}) {
    const dir = tempDir();
    const value = exampleConfig();
    change(value);

    const storage = new SqliteStorage(join(dir, 'kanban', 'kanban.db'));
    onTestFinished(() => storage.close());

    const configFile = join(dir, 'kanban.config.json');
    fs.writeFileSync(configFile, JSON.stringify({ root: './kanban', ...value }));

    return { kanban: new Kanban(storage, validateConfig(value)), storage, configFile, dir };
}

/** Boards DEV, SUP and OPS, each with the example workflow. */
export function tempBoards() {
    return tempKanban((value) => {
        value.boards.support = { ...value.boards.development, id: 'support', prefix: 'SUP' };
        value.boards.ops = { ...value.boards.development, id: 'ops', prefix: 'OPS' };
    });
}
