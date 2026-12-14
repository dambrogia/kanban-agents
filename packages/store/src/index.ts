import type { Storage } from '@kanban-agents/core';
import { SqliteStorage } from './sqlite/storage.js';

export { SqliteStorage } from './sqlite/storage.js';

/** A sqlite file path, or :memory:. postgres:// URLs come with postgres support. */
export function openStorage(location: string): Storage {
    if (/^postgres(ql)?:\/\//.test(location)) {
        throw new Error('postgres is not supported yet. Use a sqlite file');
    }

    return new SqliteStorage(location.replace(/^sqlite:/, ''));
}
