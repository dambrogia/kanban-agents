export class ConfigError extends Error {
    override name = 'ConfigError';
}

/** A call to the kanban server failed. code is the CLI's exit code for it. unreachable: the server couldn't be reached. */
export class KanbanError extends Error {
    override name = 'KanbanError';

    constructor(message: string, public readonly code: number, public readonly unreachable = false, public readonly status = 0) {
        super(message);
    }
}
