import * as fs from 'node:fs';
import { join } from 'node:path';

export type Mode = 'user' | 'root';

/** What a request runs: a short script it was sent, or a script in the repository at a commit on main. */
export type Content =
    | { kind: 'script'; script: string }
    | { kind: 'repo'; commit: string; path: string };

export type RequestState = 'pending' | 'running' | 'finished' | 'expired' | 'cancelled' | 'dead';

export type GateRequest = {
    id: string;
    /** The base32 sha256 of what it runs, as whom, on which host, for which ticket: the same request has the same hash. */
    hash: string;
    mode: Mode;
    content: Content;
    /** The sha256 of the script's bytes, as the owner was shown them. The run checks the file it runs has them. */
    sha256: string;
    ticket: string | null;
    /** sha256 of the ID and the secret. */
    secretHash: string;
    state: RequestState;
    /** Wrong codes given for it. 3 kill it. */
    wrong: number;
    from: string;
    createdAt: string;
    expiresAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    exitCode: number | null;
    /** The process that runs it, so a run whose process is gone is noticed. */
    runner: number | null;
    /** Why it finished without an exit code, such as a script that didn't match. */
    error: string | null;
    /** The last lines of its output. */
    output: string[];
};

/** The gate as a whole: wrong codes across requests, the lockout, and the reset code that lifts it. */
export type GateState = {
    /** When each wrong code of the last 24 h was given. */
    failures: string[];
    lockedAt: string | null;
    reset: { secretHash: string; id: string; sentAt: string; expiresAt: string; wrong: number } | null;
    /** When each code of the last hour was sent, to limit how many the owner gets. */
    sent: string[];
    /** The commit each repo script last ran at, for the link to what changed since. */
    lastRuns: Record<string, string>;
};

const STALE_LOCK_MS = 60_000;

/**
 * The gate's files in one folder, such as /var/lib/kanban-gate: one JSON file per request, gate.json, and the
 * repository's mirror. Every change is made under a lock and written atomically, so SSH sessions at once don't
 * lose each other's changes.
 */
export class GateStore {
    constructor(readonly dir: string) {
        fs.mkdirSync(join(dir, 'requests'), { recursive: true, mode: 0o700 });
    }

    /** Runs work while holding the state lock. Short: never hold it while a script runs. */
    async locked<T>(work: () => T | Promise<T>): Promise<T> {
        const release = await acquire(join(this.dir, 'state.lock'), 10_000);

        try {
            return await work();
        } finally {
            release();
        }
    }

    /** One run at a time on this host, as two deploys at once could step on each other. Waits up to waitMs. */
    runLock(waitMs: number): Promise<() => void> {
        return acquire(join(this.dir, 'run.lock'), waitMs);
    }

    request(id: string): GateRequest | undefined {
        return readJson<GateRequest>(this.requestFile(id));
    }

    requests(): GateRequest[] {
        return fs.readdirSync(join(this.dir, 'requests'))
            .filter((name) => name.endsWith('.json'))
            .map((name) => readJson<GateRequest>(join(this.dir, 'requests', name)))
            .filter((request): request is GateRequest => request !== undefined);
    }

    save(request: GateRequest): void {
        writeJson(this.requestFile(request.id), request);
    }

    remove(id: string): void {
        fs.rmSync(this.requestFile(id), { force: true });
    }

    gate(): GateState {
        return { failures: [], lockedAt: null, reset: null, lastRuns: {}, sent: [], ...readJson<Partial<GateState>>(join(this.dir, 'gate.json')) };
    }

    saveGate(state: GateState): void {
        writeJson(join(this.dir, 'gate.json'), state);
    }

    private requestFile(id: string): string {
        return join(this.dir, 'requests', `${id}.json`);
    }
}

function readJson<T>(file: string): T | undefined {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return undefined;
        }

        throw error;
    }
}

/** Written to a temporary file and renamed over the old one, so a reader never sees half of it. */
function writeJson(file: string, value: unknown): void {
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
}

/**
 * A lock across processes: a folder that only one can create, with the holder's pid in it. A lock whose holder
 * is gone, or that is older than a minute while its holder can't be checked, is taken over.
 */
async function acquire(path: string, waitMs: number): Promise<() => void> {
    const deadline = Date.now() + waitMs;

    for (;;) {
        try {
            fs.mkdirSync(path);
            fs.writeFileSync(join(path, 'pid'), String(process.pid));
            return () => fs.rmSync(path, { recursive: true, force: true });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw error;
            }
        }

        if (isStale(path)) {
            // renamed away first, so of two processes taking over the same stale lock, only one removes it
            const away = `${path}.stale.${process.pid}.${Date.now()}`;

            try {
                fs.renameSync(path, away);
                fs.rmSync(away, { recursive: true, force: true });
            } catch {
                // another process took it over first
            }

            continue;
        }

        if (Date.now() > deadline) {
            throw new Error('the gate is busy with another request: try again later');
        }

        await new Promise((resolve) => setTimeout(resolve, 100));
    }
}

function isStale(path: string): boolean {
    let pid: number;

    try {
        pid = Number(fs.readFileSync(join(path, 'pid'), 'utf8'));
    } catch {
        // just created, its pid not written yet, unless that was long ago
        const stat = fs.statSync(path, { throwIfNoEntry: false });
        return stat === undefined || Date.now() - stat.mtimeMs > STALE_LOCK_MS;
    }

    try {
        process.kill(pid, 0);
        return false;
    } catch (error) {
        // EPERM: it runs, as another user
        return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
}
