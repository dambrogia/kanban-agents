import type { Hitl } from './config.js';
import { InvalidError } from './errors.js';
import type { Role } from './storage.js';

/** run is the run's UUID: on an agent's entries, and on the dispatcher's hold, commit, abort and the move a commit applies. */
export type LogEvent = { author?: string | undefined; run?: string | undefined } & (
    /** hitl is what the status it was filed or moved into says, as of then, when people handle it. */
    | { type: 'create'; status: string; hitl?: Hitl | undefined }
    | { type: 'move'; from: string; to: string; comment?: string | undefined; hitl?: Hitl | undefined }
    | { type: 'comment'; comment: string }
    | { type: 'take' | 'release' }
    | { type: 'block' | 'unblock'; ticket?: string | undefined; reason?: string | undefined }
    /** A move made while the ticket was held: applied by commit, or discarded by abort. */
    | { type: 'pending-move'; from: string; to: string; comment?: string | undefined }
    | { type: 'hold' | 'commit'; by: string }
    | { type: 'abort'; reason: string; by: string; discarded?: string | undefined }
    /** Whoever works on the ticket is still alive. */
    | { type: 'heartbeat'; status: string }
    /** A ticket that blocked this one reached the end column. The comment is from its last move. */
    | { type: 'blocker-finished'; ticket: string; status: string; comment?: string | undefined }
    | { type: 'archive' }
    | { type: 'attach'; name: string; bytes: number }
    | { type: 'detach'; name: string }
);

/**
 * role is the author's token role. For an agent's token, agent and run (the run's UUID) say which agent worked in
 * which run, because its name only embeds them. They are set when the entry is written.
 */
export type LogEntry = { at: string; role?: Role | undefined; agent?: string | undefined; run?: string | undefined } & LogEvent;

/** One line in the board's activity: takes, moves and releases. Comments stay in the ticket's own log. */
export type Activity = {
    at: string;
    ticket: string;
    type: 'take' | 'move' | 'release';
    /** Where the ticket was, and where it is now. The same unless it moved. */
    from: string;
    to: string;
    /** Someone started working on it: it was free before, and is taken now. */
    pulled: boolean;
    author?: string | undefined;
};

/** A log entry as it is stored, with its activity line if it has one. */
export type LogRecord = { entry: LogEntry; activity?: Activity | undefined };

const MAX_TEXT = 2000;

/** Keeps agents from pasting whole test runs into the log. */
export function checkLogEvent(event: LogEvent): void {
    const texts = {
        comment: 'comment' in event ? event.comment : undefined,
        reason: 'reason' in event ? event.reason : undefined,
    };

    for (const [field, text] of Object.entries(texts)) {
        const length = text?.length ?? 0;

        if (length > MAX_TEXT) {
            throw new InvalidError(`The ${field} is ${length} characters, but the most is ${MAX_TEXT}. Put the details in the ticket's markdown`);
        }
    }
}
