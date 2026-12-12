import * as fs from 'node:fs';
import { ignoreMissing } from '#src/service/file-structure';

export type LogEvent = { author?: string | undefined } & (
    | { type: 'move'; from: string; to: string; comment?: string | undefined }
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
);

export type LogEntry = { at: string } & LogEvent;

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
            throw new Error(`The ${field} is ${length} characters, but the most is ${MAX_TEXT}. Put the details in the ticket's markdown`);
        }
    }
}

export function appendLog(file: string, entry: LogEntry): void {
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
}

/** Oldest first. */
export function readLog(file: string): LogEntry[] {
    const lines = (ignoreMissing(() => fs.readFileSync(file, 'utf8')) ?? '').split('\n');

    return lines.filter((line) => line !== '').map((line, index) => {
        try {
            return JSON.parse(line);
        } catch (error) {
            throw new Error(`Invalid ticket log ${file}, entry ${index + 1}: ${line}`, { cause: error });
        }
    });
}
