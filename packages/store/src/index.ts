import type { Storage } from '@kanban-agents/core';
import { PostgresStorage } from './postgres/storage.js';
import { SqliteStorage } from './sqlite/storage.js';

export { PostgresStorage } from './postgres/storage.js';
export { SqliteStorage } from './sqlite/storage.js';

/** A postgres:// or postgresql:// URL, or a sqlite file, with or without sqlite: in front, or :memory:. */
export function openStorage(location: string): Storage {
    if (/^postgres(ql)?:\/\//.test(location)) {
        return new PostgresStorage(location);
    }

    return new SqliteStorage(location.replace(/^sqlite:/, ''));
}
