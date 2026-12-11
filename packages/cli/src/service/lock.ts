import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname } from 'node:path';
import { hasCode, ignoreMissing } from '#src/service/file-structure';

type LockOptions = {
    /** Age at which a lock counts as left behind by a crash. Writes take milliseconds. */
    staleMs?: number;
    /** How long to wait for the lock. Longer than staleMs, so waiting outlasts a crash. */
    timeoutMs?: number;
};

const RETRY_MS = 20;

/** Runs fn while holding the lock file, so only one process at a time gets past it. */
export function withLock<T>(file: string, fn: () => T, options: LockOptions = {}): T {
    const { staleMs = 10_000, timeoutMs = 15_000 } = options;
    const token = randomUUID();
    const deadline = Date.now() + timeoutMs;

    fs.mkdirSync(dirname(file), { recursive: true });

    while (! acquire(file, token)) {
        if (isStale(file, staleMs)) {
            removeStale(file, staleMs);
        } else if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for lock ${file}`);
        }

        sleep(RETRY_MS);
    }

    try {
        return fn();
    } finally {
        // if we were slow enough to lose the lock, it belongs to someone else now
        if (ignoreMissing(() => fs.readFileSync(file, 'utf8')) === token) {
            fs.rmSync(file, { force: true });
        }
    }
}

function acquire(file: string, token: string): boolean {
    try {
        fs.writeFileSync(file, token, { flag: 'wx' });
        return true;
    } catch (error) {
        if (hasCode(error, 'EEXIST')) {
            return false;
        }

        throw error;
    }
}

function isStale(file: string, staleMs: number): boolean {
    const stat = ignoreMissing(() => fs.statSync(file));

    return stat !== undefined && Date.now() - stat.mtimeMs > staleMs;
}

/**
 * Two waiters can both see the same stale lock. Without a second lock around the
 * removal, the slower one would delete the lock the faster one just took.
 */
function removeStale(file: string, staleMs: number): void {
    const guard = `${file}.stale`;

    if (! acquire(guard, '')) {
        // a crash in here would otherwise block the lock for good
        if (isStale(guard, staleMs)) {
            fs.rmSync(guard, { force: true });
        }
        return;
    }

    try {
        if (isStale(file, staleMs)) {
            fs.rmSync(file, { force: true });
        }
    } finally {
        fs.rmSync(guard, { force: true });
    }
}

function sleep(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
