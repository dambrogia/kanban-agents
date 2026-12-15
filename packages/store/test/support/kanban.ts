import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inject, onTestFinished } from 'vitest';
import { Kanban, validateConfig, type Storage } from '@kanban-agents/core';
import { openStorage } from '#src/index';
import { createTestDatabase } from '#src/testing';

/** The store these tests run on, set by the vitest project. */
export const backend: 'sqlite' | 'postgres' = process.env.KANBAN_TEST_STORE === 'postgres' ? 'postgres' : 'sqlite';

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
 * Where a new, empty store for this test is: a sqlite file in dir, or a new postgres database, removed after the
 * test.
 */
export async function tempDatabase(dir: string): Promise<string> {
    if (backend === 'sqlite') {
        return join(dir, 'kanban', 'kanban.db');
    }

    const database = await createTestDatabase(inject('postgresUrl'));
    onTestFinished(() => database.drop());
    return database.url;
}

/** A new, empty store, closed after the test. */
export async function tempStorage(): Promise<{ storage: Storage; database: string }> {
    const database = await tempDatabase(tempDir());
    const storage = openStorage(database);
    onTestFinished(() => storage.close());
    return { storage, database };
}

/**
 * Boards on a new store, from the example config after change(). The config file has the same boards, and the
 * database, a sqlite file or a postgres URL, so other processes share them.
 */
export async function tempKanban(change: (config: ReturnType<typeof exampleConfig>) => void = () => {}) {
    const dir = tempDir();
    const value = exampleConfig();
    change(value);

    const database = await tempDatabase(dir);
    const storage = openStorage(database);
    onTestFinished(() => storage.close());

    const configFile = join(dir, 'kanban.config.json');
    fs.writeFileSync(configFile, JSON.stringify({ database, ...value }));

    return { kanban: new Kanban(storage, validateConfig(value)), storage, configFile, dir };
}

/** Boards DEV, SUP and OPS, each with the example workflow. */
export function tempBoards() {
    return tempKanban((value) => {
        value.boards.support = { ...value.boards.development, id: 'support', prefix: 'SUP' };
        value.boards.ops = { ...value.boards.development, id: 'ops', prefix: 'OPS' };
    });
}
