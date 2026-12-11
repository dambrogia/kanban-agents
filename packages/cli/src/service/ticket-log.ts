import * as fs from 'node:fs';
import { ignoreMissing } from '#src/service/file-structure';

export type LogEvent = { author?: string | undefined } & (
    | { type: 'move'; from: string; to: string; comment?: string | undefined }
    | { type: 'comment'; comment: string }
    | { type: 'take' | 'release' }
    | { type: 'block' | 'unblock'; ticket?: string | undefined; reason?: string | undefined }
    /** A ticket that blocked this one reached the end column. The comment is from its last move. */
    | { type: 'blocker-finished'; ticket: string; status: string; comment?: string | undefined }
);

export type LogEntry = { at: string } & LogEvent;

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
