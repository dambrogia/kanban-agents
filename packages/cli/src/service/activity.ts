import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { childFiles, ignoreMissing } from '#src/service/file-structure';

/** One line in the board's activity log. Comments stay in the ticket's own log. */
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

/** Lines are small enough to append without a lock. */
export function appendActivity(file: string, activity: Activity): void {
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(activity) + '\n');
}

/** Oldest first. Reads the files from the newest day back, and only as far as needed. */
export function readActivity(dir: string, { since, last = Infinity }: { since?: Date | undefined; last?: number | undefined }): Activity[] {
    const firstDay = since?.toISOString().slice(0, 10) ?? '';
    const days = childFiles(dir)
        .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && name.slice(0, 10) >= firstDay)
        .sort()
        .reverse();

    let found: Activity[] = [];

    for (const day of days) {
        if (found.length >= last) {
            break;
        }

        found = [...readDay(join(dir, day)), ...found];
    }

    const recent = since === undefined ? found : found.filter(({ at }) => Date.parse(at) >= since.getTime());

    return last === Infinity ? recent : recent.slice(-last);
}

function readDay(file: string): Activity[] {
    const lines = (ignoreMissing(() => fs.readFileSync(file, 'utf8')) ?? '').split('\n');

    return lines.filter((line) => line !== '').map((line) => {
        try {
            return JSON.parse(line);
        } catch (error) {
            throw new Error(`Invalid activity log ${file}: ${line}`, { cause: error });
        }
    });
}
