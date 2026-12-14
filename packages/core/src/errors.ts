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

/** Someone else changed the ticket first. */
export class ConflictError extends Error {
    override name = 'ConflictError';
}

/** The board config changed while the operation ran. Doing it again uses the new one. */
export class ConfigChangedError extends ConflictError {
    override name = 'ConfigChangedError';
}

export class ConfigError extends Error {
    override name = 'ConfigError';
}

/** The input breaks a rule, such as a field that is too long or a value in the wrong format. */
export class InvalidError extends Error {
    override name = 'InvalidError';
}

/** Over a size limit, such as the markdown or an attachment. */
export class TooLargeError extends InvalidError {
    override name = 'TooLargeError';
}

/** The caller may not do this, such as an agent moving a ticket out of a status where people decide. */
export class ForbiddenError extends Error {
    override name = 'ForbiddenError';
}
