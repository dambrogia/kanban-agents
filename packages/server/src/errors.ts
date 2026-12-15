import { HTTPException } from 'hono/http-exception';
import {
    BlockedError, ConfigError, ConflictError, ForbiddenError, InvalidError, MoveError, NotFoundError, TooLargeError, WipLimitError,
} from '@kanban-agents/core';

/** No valid token. */
export class UnauthorizedError extends Error {
    override name = 'UnauthorizedError';
}

/** Too many requests of one kind from one token in a while. */
export class RateLimitedError extends Error {
    override name = 'RateLimitedError';
}

/** Nothing works before the owner applies a board config. */
export class NoConfigError extends Error {
    override name = 'NoConfigError';
}

/** What every error response has. code is the exit code the kanban CLI uses for it. */
export type ErrorBody = { error: string; message: string; code: number };

export type HttpError = { status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 422 | 429 | 500 | 503; body: ErrorBody };

/** The HTTP status and the CLI's exit code for each kind of error. */
export function toHttp(error: unknown): HttpError {
    const message = error instanceof Error ? error.message : String(error);
    const body = (code: number) => ({ error: error instanceof Error ? error.name : 'Error', message, code });

    if (error instanceof NotFoundError) return { status: 404, body: body(3) };
    if (error instanceof MoveError || error instanceof BlockedError || error instanceof WipLimitError) return { status: 422, body: body(2) };
    if (error instanceof ConflictError) return { status: 409, body: body(5) };
    if (error instanceof ConfigError) return { status: 400, body: body(4) };
    if (error instanceof TooLargeError) return { status: 413, body: body(8) };
    if (error instanceof InvalidError) return { status: 400, body: body(1) };
    if (error instanceof ForbiddenError) return { status: 403, body: body(7) };
    if (error instanceof UnauthorizedError) return { status: 401, body: body(7) };
    if (error instanceof NoConfigError) return { status: 503, body: body(4) };
    if (error instanceof RateLimitedError) return { status: 429, body: body(1) };
    // Hono's own, such as malformed JSON or a wrong Content-Type
    if (error instanceof HTTPException && [400, 413, 415].includes(error.status)) {
        return { status: error.status as 400 | 413 | 415, body: { error: 'InvalidError', message, code: error.status === 413 ? 8 : 1 } };
    }

    // the details are in the server's log, not for callers
    return { status: 500, body: { error: 'InternalError', message: 'Something went wrong on the server. Its log has the details', code: 1 } };
}
