export class NotFoundError extends Error {
    override name = 'NotFoundError';
}

/** The board's edges don't allow this move. */
export class MoveError extends Error {
    override name = 'MoveError';

    constructor(ticket: string, from: string, to: string, public readonly allowed: string[]) {
        super(`${ticket}: ${from} -> ${to} is not allowed; allowed: ${allowed.join(', ') || 'none'}`);
    }
}

/** The ticket can't move on until its blockers are finished or removed. */
export class BlockedError extends Error {
    override name = 'BlockedError';
}

/** The board has too much unfinished work to start the ticket. */
export class WipLimitError extends Error {
    override name = 'WipLimitError';
}

/** Someone else changed the ticket after it was loaded. */
export class ConflictError extends Error {
    override name = 'ConflictError';
}

export class ConfigError extends Error {
    override name = 'ConfigError';
}
