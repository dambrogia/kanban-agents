export class ConfigError extends Error {
    override name = 'ConfigError';
}

/** A kanban command failed. The exit code says why, as documented by kanban-cli. */
export class KanbanError extends Error {
    override name = 'KanbanError';

    constructor(message: string, public readonly code: number) {
        super(message);
    }
}
