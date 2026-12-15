import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { constants, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import type { Level } from '@kanban-agents/core';
import { createSinks, type Sink } from '@kanban-agents/notify';
import { contentHash, hashSecret, isRequestId, newSecret, parseCode, requestId, secretMatches } from './codes.js';
import type { HostConfig } from './config.js';
import { GateStore, type Content, type GateRequest } from './state.js';

/** A command or two. Anything longer goes in the repository, where the owner reads it on its web page. */
const INLINE_LINES = 5;
const INLINE_LINE_CHARS = 200;
/** Spaces in a row: more could push a command out of sight in the message. */
const MAX_SPACES = 8;
/** The last lines of a run's output, kept and sent with its result. */
const TAIL_LINES = 20;
/** Wrong codes for one request before it is dead. */
const WRONG_PER_REQUEST = 3;
/** Wrong codes across the host within a day before the gate locks. */
const WRONG_PER_DAY = 10;
/** So the owner isn't flooded: at most this many requests wait at once, and this many codes are sent an hour. */
const MAX_PENDING = 5;
const CODES_PER_HOUR = 10;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A reset code lasts an hour, and another can be asked for an hour after the last. */
const RESET_ID = 'RST';
/** Finished, expired, cancelled and dead requests are kept this long. */
const KEEP_MS = 30 * DAY_MS;
/** How long a run waits for another on this host to finish. */
const RUN_WAIT_MS = 15 * 60_000;
/** The exit code of a refusal, which scripts rarely use themselves. */
export const REFUSED = 125;

const TICKET = /^[A-Z][A-Z0-9]*-[0-9]+$/;
const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
/** Relative, without . or .. parts, and no part starting with a dash. */
const PATH = /^(?!.*(^|\/)\.\.?(\/|$))(?!.*(^|\/)-)[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

const USAGE = `commands:
  request <user|root> [TICKET]                        a command or two on stdin, up to ${INLINE_LINES} lines
  request-repo <user|root> <commit> <path> [TICKET]   a script in the repository, at a commit on main
  run <code>                                          runs an approved request, once
  status <id>
  cancel <id>
  reset [code]                                        asks for a code that lifts a lockout, or uses one`;

/** Refused: shown as REFUSED: <message>, with exit code 125. */
export class Refusal extends Error {
    override name = 'Refusal';
}

export type HostOptions = {
    /** SSH_ORIGINAL_COMMAND. */
    command: string;
    stdin: NodeJS.ReadableStream;
    stdout: Writable;
    stderr: Writable;
    config: HostConfig;
    store: GateStore;
    /** Who asked: SSH_CLIENT's address. */
    from: string;
    now?: () => Date;
    /** Sinks, instead of the config's: for tests. */
    sinks?: Sink[];
    runWaitMs?: number;
    /** The sudo program, for tests. */
    sudo?: string;
};

type Notice = { level: Level; message: string; ticket: string | null };

/**
 * The gate on a host: the SSH forced command of the gate key. A request is
 * described to the owner with a code, such as CM3-M9SK, through the host's own sinks. Whoever brings that code
 * back with run runs it, once, while it hasn't expired. The code only fits that request,
 * and the run checks the script's bytes are the ones the request was made for, so it is safe to hand to whoever
 * runs it.
 */
export async function runHost(options: HostOptions): Promise<number> {
    try {
        return await new Host(options).handle();
    } catch (error) {
        if (error instanceof Refusal) {
            options.stderr.write(`REFUSED: ${error.message}\n`);
            return REFUSED;
        }

        throw error;
    }
}

class Host {
    private readonly config: HostConfig;
    private readonly store: GateStore;
    private readonly sinks: Sink[];
    private readonly now: () => Date;
    /** Messages decided under the state lock, sent after it is released. */
    private readonly notices: Notice[] = [];

    constructor(private readonly options: HostOptions) {
        this.config = options.config;
        this.store = options.store;
        this.now = options.now ?? (() => new Date());
        this.sinks = options.sinks ?? createSinks(this.config.notify, { ...process.env, ...this.config.env });
    }

    async handle(): Promise<number> {
        try {
            return await this.dispatch();
        } finally {
            await this.flush();
        }
    }

    private async dispatch(): Promise<number> {
        const [name, ...args] = this.options.command.trim().split(/\s+/).filter((word) => word !== '');

        if (name === 'reset') {
            return this.reset(args);
        }

        await this.store.locked(() => this.refuseIfLocked());

        switch (name) {
            case 'request':
                return this.request(args, false);
            case 'request-repo':
                return this.request(args, true);
            case 'run':
                return this.run(args);
            case 'status':
                return this.status(args);
            case 'cancel':
                return this.cancel(args);
            default:
                throw new Refusal(`unknown command.\n${USAGE}`);
        }
    }

    private refuseIfLocked(): void {
        const gate = this.store.gate();

        if (gate.lockedAt !== null) {
            throw new Refusal(`the gate is locked since ${gate.lockedAt}, after ${WRONG_PER_DAY} wrong codes in a day. The owner lifts it with reset`);
        }
    }

    // request

    private async request(args: string[], repo: boolean): Promise<number> {
        const [mode, ...rest] = args;

        if (mode !== 'user' && mode !== 'root') {
            throw new Refusal(`give user or root.\n${USAGE}`);
        }

        let content: Content;
        let ticketArg: string | undefined;
        let bytes: Buffer;

        if (repo) {
            const [commit, path, ticket, ...extra] = rest;

            if (commit === undefined || path === undefined || extra.length > 0) {
                throw new Refusal(USAGE);
            }

            if (! COMMIT.test(commit)) {
                throw new Refusal('the commit must be a full hash');
            }

            if (! PATH.test(path)) {
                throw new Refusal('the path must be relative, without . or .. parts, odd characters, or a part starting with -');
            }

            content = { kind: 'repo', commit, path };
            ticketArg = ticket;
            // outside the state lock: fetching can take a while
            bytes = this.repoScript(commit, path);
        } else {
            if (rest.length > 1) {
                throw new Refusal(USAGE);
            }

            bytes = await readLimited(this.options.stdin, INLINE_LINES * (INLINE_LINE_CHARS + 1));
            content = { kind: 'script', script: checkInline(bytes) };
            ticketArg = rest[0];
        }

        if (ticketArg !== undefined && ! TICKET.test(ticketArg)) {
            throw new Refusal('the ticket must look like OPS-12');
        }

        const ticket = ticketArg ?? null;
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const hash = contentHash([this.config.host, mode, ticket ?? '', sha256,
            ...(content.kind === 'repo' ? ['repo', content.commit, content.path] : ['script'])]);
        const now = this.now();

        const created = await this.store.locked(() => {
            this.expireAndPrune(now);
            const requests = this.store.requests();
            const same = requests.find((found) => found.hash === hash && found.state === 'pending');

            if (same !== undefined) {
                return { request: same, secret: undefined };
            }

            const gate = this.store.gate();
            gate.sent = gate.sent.filter((at) => now.getTime() - Date.parse(at) < HOUR_MS);

            if (requests.filter((found) => found.state === 'pending').length >= MAX_PENDING) {
                throw new Refusal(`${MAX_PENDING} requests already wait for the owner: wait for them, or cancel some`);
            }

            if (gate.sent.length >= CODES_PER_HOUR) {
                throw new Refusal(`${CODES_PER_HOUR} codes were sent to the owner in the last hour: try again later`);
            }

            // every request on file keeps its ID until it is pruned
            const taken = new Set(requests.map((found) => found.id));
            const id = requestId(hash, (candidate) => taken.has(candidate) || candidate === RESET_ID);

            if (id === undefined) {
                throw new Refusal('no free request ID: try again later');
            }

            const secret = newSecret();
            const request: GateRequest = {
                id, hash, mode, content, sha256, ticket,
                secretHash: hashSecret(id, secret),
                state: 'pending',
                wrong: 0,
                from: this.options.from,
                createdAt: now.toISOString(),
                expiresAt: new Date(now.getTime() + this.config.expiryHours * HOUR_MS).toISOString(),
                startedAt: null,
                finishedAt: null,
                exitCode: null,
                runner: null,
                error: null,
                output: [],
            };
            this.store.save(request);
            gate.sent.push(now.toISOString());
            this.store.saveGate(gate);
            return { request, secret };
        });

        const { request, secret } = created;

        if (secret === undefined) {
            this.options.stderr.write(`${request.id} is already waiting for approval, until ${request.expiresAt}. Its code was sent then\n`);
            this.options.stdout.write(`${request.id}\n`);
            return 0;
        }

        const sent = await this.send('action', this.describe(request, secret, bytes), request.ticket);

        if (sent.length === 0) {
            // nobody has the code, so the request is no use
            await this.store.locked(() => this.store.remove(request.id));
            throw new Refusal('the code could not be sent to the owner, so nothing was requested. Try again later');
        }

        this.options.stderr.write('Sent to the owner for approval. Once approved, run it with the code they give: run <code>\n');
        this.options.stdout.write(`${request.id}\n`);
        return 0;
    }

    /**
     * The message with the code, near the top. A repository script is linked, not shown: its web page shows the
     * whole file, highlighted, beside what it uses. A short inline script is shown whole.
     */
    private describe(request: GateRequest, secret: string, bytes: Buffer): string {
        const who = request.mode === 'root' ? 'root' : this.config.runAs ?? userInfo().username;
        const lines = [
            [this.config.host, request.ticket, `as ${who}`].filter((part) => part !== null).join(' · ') + `, from ${request.from}`,
            `Approve: ${request.id}-${secret}   (expires ${request.expiresAt.slice(0, 16).replace('T', ' ')} UTC)`,
            '',
        ];
        const lineCount = bytes.toString('latin1').replace(/\n$/, '').split('\n').length;

        if (request.content.kind === 'repo') {
            const { commit, path } = request.content;
            const web = this.config.repo!.web.replace(/\/$/, '');
            const previous = this.store.gate().lastRuns[path];

            lines.push(`${path} at ${commit.slice(0, 12)} on main, ${count(lineCount, 'line')}, sha256 ${request.sha256.slice(0, 12)}`);
            lines.push(`The script: ${web}/blob/${commit}/${path}`);
            lines.push(previous === undefined ? 'First run here'
                : previous === commit ? 'Same commit as its last run here'
                : `Changes since its last run here: ${web}/compare/${previous}...${commit}`);
        } else {
            lines.push(`${count(lineCount, 'line')}:`, ...request.content.script.replace(/\n$/, '').split('\n'));
        }

        return lines.join('\n');
    }

    // run

    private async run(args: string[]): Promise<number> {
        if (args.length !== 1) {
            throw new Refusal(USAGE);
        }

        const code = parseCode(args[0]!);
        const now = this.now();

        const request = await this.store.locked(() => {
            this.expireAndPrune(now);
            const found = code === undefined ? undefined : this.store.request(code.id);

            if (code === undefined || found === undefined) {
                this.wrongCode(now, undefined);
                throw new Refusal('that code doesn\'t match any request');
            }

            if (found.state !== 'pending') {
                throw new Refusal(`request ${found.id} is ${found.state}${found.state === 'finished' ? `, with exit code ${found.exitCode}: a code runs once` : ''}`);
            }

            if (! secretMatches(found.id, code.secret, found.secretHash)) {
                throw new Refusal(this.wrongCode(now, found)
                    ? `wrong code: request ${found.id} is dead after ${WRONG_PER_REQUEST} wrong codes`
                    : 'wrong code');
            }

            found.state = 'running';
            found.startedAt = now.toISOString();
            found.runner = process.pid;
            this.store.save(found);
            return found;
        });

        // the script's output goes back over SSH. If the connection drops, the run goes on and is still recorded
        const stdout = this.options.stdout;
        let connected = true;
        stdout.on('error', () => { connected = false; });
        const ignoreHangup = () => { connected = false; };
        process.on('SIGHUP', ignoreHangup);

        try {
            const release = await this.store.runLock(this.options.runWaitMs ?? RUN_WAIT_MS);
            let result: { exitCode: number | null; output: string[]; error: string | null };

            try {
                result = await this.execute(request, (chunk) => {
                    if (connected) {
                        stdout.write(chunk);
                    }
                });
            } finally {
                release();
            }

            await this.finish(request, result);

            if (result.exitCode === null) {
                this.options.stderr.write(`REFUSED: ${result.error}\n`);
                return REFUSED;
            }

            return result.exitCode;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await this.finish(request, { exitCode: null, output: [], error: message });
            throw new Refusal(message);
        } finally {
            process.off('SIGHUP', ignoreHangup);
        }
    }

    /**
     * Runs the script from a temporary folder: as the gate's SSH user, or through sudo as root or config.runAs. A
     * repository script is the repository unpacked at its commit, without its export
     * attributes. Its file must be a plain file with the bytes the request was made for: otherwise nothing runs.
     */
    private async execute(request: GateRequest, write: (chunk: Buffer) => void): Promise<{ exitCode: number | null; output: string[]; error: string | null }> {
        const workdir = fs.mkdtempSync(join(tmpdir(), 'kanban-gate-'));
        fs.chmodSync(workdir, 0o755);

        try {
            let target: string;

            if (request.content.kind === 'repo') {
                const mirror = this.mirror(request.content.commit, false);
                const archive = git(['archive', request.content.commit], mirror);
                const unpacked = spawnSync('tar', ['-x', '--no-same-owner', '-C', workdir], { input: archive });

                if (unpacked.status !== 0) {
                    return { exitCode: null, output: [], error: `the repository could not be unpacked: ${unpacked.stderr.toString().trim()}` };
                }

                target = request.content.path;
            } else {
                target = 'script.sh';
                fs.writeFileSync(join(workdir, target), request.content.script, { mode: 0o644 });
            }

            const stat = fs.lstatSync(join(workdir, target), { throwIfNoEntry: false });
            const actual = stat?.isFile() ? createHash('sha256').update(fs.readFileSync(join(workdir, target))).digest('hex') : undefined;

            if (actual !== request.sha256) {
                return { exitCode: null, output: [], error: `${target} isn't the script that was approved, so it didn't run` };
            }

            const sudo = this.options.sudo ?? 'sudo';
            // as root or runAs through sudo, or else as the SSH user, without sudo
            const command = request.mode === 'root' ? [sudo, '-n', '--', 'bash', `./${target}`]
                : this.config.runAs !== undefined ? [sudo, '-n', '-u', this.config.runAs, '--', 'bash', `./${target}`]
                : ['bash', `./${target}`];
            const lines: string[] = [];
            let partial = '';
            const keep = (chunk: Buffer) => {
                write(chunk);
                const split = (partial + chunk.toString('utf8')).split('\n');
                partial = split.pop()!;
                lines.push(...split);
                lines.splice(0, Math.max(0, lines.length - TAIL_LINES));
            };

            const exitCode = await new Promise<number>((resolve) => {
                // its own process group, so a hang-up of the SSH session doesn't reach it
                const child = spawn(command[0]!, command.slice(1), { cwd: workdir, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
                child.stdout.on('data', keep);
                child.stderr.on('data', keep);
                child.once('error', (error) => {
                    lines.push(`could not start ${command[0]}: ${error.message}`);
                    resolve(127);
                });
                // killed by a signal: 128 and its number, as a shell reports it
                child.once('close', (code, signal) => resolve(code ?? 128 + (signal === null ? 0 : constants.signals[signal])));
            });

            if (partial !== '') {
                lines.push(partial);
            }

            return { exitCode, output: lines.slice(-TAIL_LINES), error: null };
        } finally {
            fs.rmSync(workdir, { recursive: true, force: true });
        }
    }

    private async finish(request: GateRequest, { exitCode, output, error }: { exitCode: number | null; output: string[]; error: string | null }): Promise<void> {
        const at = this.now().toISOString();

        await this.store.locked(() => {
            const current = this.store.request(request.id) ?? request;
            Object.assign(current, { state: 'finished', finishedAt: at, exitCode, error, output, runner: null });
            this.store.save(current);

            if (exitCode !== null && current.content.kind === 'repo') {
                const gate = this.store.gate();
                gate.lastRuns[current.content.path] = current.content.commit;
                this.store.saveGate(gate);
            }
        });

        const shown = error ?? (output.join('\n').slice(-3_000) || '(no output)');
        this.notices.push({
            level: exitCode === 0 ? 'info' : 'error',
            message: `${this.config.host}${request.ticket === null ? '' : ` · ${request.ticket}`}: ${request.id} `
                + `${exitCode === null ? 'didn\'t run' : `finished with exit code ${exitCode}`}\n\n${shown}`,
            ticket: request.ticket,
        });
    }

    // status and cancel

    private async status(args: string[]): Promise<number> {
        const id = args[0]?.toUpperCase();

        if (args.length !== 1 || id === undefined || ! isRequestId(id)) {
            throw new Refusal(USAGE);
        }

        const request = await this.store.locked(() => {
            this.expireAndPrune(this.now());
            return this.store.request(id);
        });

        if (request === undefined) {
            throw new Refusal(`no request ${id}`);
        }

        const { secretHash: _secretHash, hash: _hash, runner: _runner, content, ...shown } = request;
        const what = content.kind === 'repo' ? { commit: content.commit, path: content.path } : { script: content.script };
        this.options.stdout.write(`${JSON.stringify({ ...shown, ...what }, null, 2)}\n`);
        return 0;
    }

    private async cancel(args: string[]): Promise<number> {
        const id = args[0]?.toUpperCase();

        if (args.length !== 1 || id === undefined || ! isRequestId(id)) {
            throw new Refusal(USAGE);
        }

        await this.store.locked(() => {
            this.expireAndPrune(this.now());
            const request = this.store.request(id);

            if (request === undefined || request.state !== 'pending') {
                throw new Refusal(request === undefined ? `no request ${id}` : `request ${id} is ${request.state}, so it can't be cancelled`);
            }

            request.state = 'cancelled';
            this.store.save(request);
        });

        this.options.stdout.write('cancelled\n');
        return 0;
    }

    // wrong codes and the lockout

    /** Counts a wrong code against the request, and the gate. Must run under the state lock. Returns whether the request died. */
    private wrongCode(now: Date, request: GateRequest | undefined): boolean {
        if (request !== undefined) {
            request.wrong += 1;

            if (request.wrong >= WRONG_PER_REQUEST) {
                request.state = 'dead';
                this.notices.push({ level: 'warn', message: `${this.config.host}: request ${request.id} is dead after ${WRONG_PER_REQUEST} wrong codes, from ${this.options.from}`, ticket: request.ticket });
            }

            this.store.save(request);
        }

        const gate = this.store.gate();
        gate.failures = [...gate.failures.filter((at) => now.getTime() - Date.parse(at) < DAY_MS), now.toISOString()];

        if (gate.failures.length >= WRONG_PER_DAY && gate.lockedAt === null) {
            gate.lockedAt = now.toISOString();
            this.notices.push({
                level: 'critical',
                message: `${this.config.host}: the gate is locked after ${WRONG_PER_DAY} wrong codes in a day, the last from ${this.options.from}. `
                    + 'Nothing runs until it is reset: reset, then reset with the code sent',
                ticket: null,
            });
        }

        this.store.saveGate(gate);
        return request?.state === 'dead';
    }

    /**
     * reset sends a code that lifts the lockout, at most once an hour. reset <code> uses it: 3 wrong ones void it.
     * Only while the gate is locked.
     */
    private async reset(args: string[]): Promise<number> {
        const now = this.now();

        if (args.length > 1) {
            throw new Refusal(USAGE);
        }

        if (args.length === 0) {
            const secret = await this.store.locked(() => {
                const gate = this.store.gate();

                if (gate.lockedAt === null) {
                    throw new Refusal('the gate isn\'t locked');
                }

                if (gate.reset !== null && now.getTime() - Date.parse(gate.reset.sentAt) < HOUR_MS) {
                    throw new Refusal(`a reset code was sent at ${gate.reset.sentAt}: use it, or ask for another an hour after`);
                }

                const fresh = newSecret();
                gate.reset = {
                    id: RESET_ID,
                    secretHash: hashSecret(RESET_ID, fresh),
                    sentAt: now.toISOString(),
                    expiresAt: new Date(now.getTime() + HOUR_MS).toISOString(),
                    wrong: 0,
                };
                this.store.saveGate(gate);
                return fresh;
            });

            const sent = await this.send('action', `${this.config.host}: unlock the gate with ${RESET_ID}-${secret} (expires in an hour), asked from ${this.options.from}`, null);

            if (sent.length === 0) {
                throw new Refusal('the reset code could not be sent to the owner');
            }

            this.options.stdout.write('sent\n');
            return 0;
        }

        const code = parseCode(args[0]!);

        await this.store.locked(() => {
            const gate = this.store.gate();
            const reset = gate.reset;

            if (gate.lockedAt === null) {
                throw new Refusal('the gate isn\'t locked');
            }

            // a voided code is kept until the next is asked for, so the hour between them still counts
            if (reset === null || Date.parse(reset.expiresAt) <= now.getTime() || reset.wrong >= WRONG_PER_REQUEST) {
                throw new Refusal('no reset code is valid: ask for one with reset');
            }

            if (code === undefined || code.id !== reset.id || ! secretMatches(reset.id, code.secret, reset.secretHash)) {
                reset.wrong += 1;
                this.store.saveGate(gate);
                throw new Refusal(reset.wrong >= WRONG_PER_REQUEST ? 'wrong code: the reset code is void, ask for another an hour after it was sent' : 'wrong code');
            }

            this.store.saveGate({ ...gate, failures: [], lockedAt: null, reset: null });
        });

        this.notices.push({ level: 'warn', message: `${this.config.host}: the gate is unlocked, from ${this.options.from}`, ticket: null });
        this.options.stdout.write('unlocked\n');
        return 0;
    }

    // helpers

    /**
     * Marks pending requests past their time as expired, and runs whose process is gone as finished without an
     * exit code, and deletes old ones. Must run under the state lock.
     */
    private expireAndPrune(now: Date): void {
        for (const request of this.store.requests()) {
            if (request.state === 'pending' && Date.parse(request.expiresAt) <= now.getTime()) {
                request.state = 'expired';
                this.store.save(request);
            } else if (request.state === 'running' && (request.runner === null || ! isAlive(request.runner))) {
                Object.assign(request, { state: 'finished', finishedAt: now.toISOString(), error: 'the run stopped without finishing', runner: null });
                this.store.save(request);
            } else if (request.state !== 'pending' && request.state !== 'running' && now.getTime() - Date.parse(request.createdAt) > KEEP_MS) {
                this.store.remove(request.id);
            }
        }
    }

    /** Sends what was decided under the lock. */
    private async flush(): Promise<void> {
        for (const notice of this.notices.splice(0)) {
            await this.send(notice.level, notice.message, notice.ticket);
        }
    }

    /** Sends to every sink that takes the level, all at once. Returns the names of those that got it. */
    private async send(level: Level, message: string, ticket: string | null): Promise<string[]> {
        const targets = this.sinks.filter((sink) => sink.levels.includes(level));
        const at = this.now().toISOString();
        const results = await Promise.allSettled(targets.map((sink) =>
            sink.send({ key: `gate:${this.config.host}:${at}`, level, message, ticket: ticket ?? undefined, at })));

        results.forEach((result, index) => {
            if (result.status === 'rejected') {
                this.options.stderr.write(`warning: ${targets[index]!.name} didn't get the message: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}\n`);
            }
        });

        return targets.filter((_, index) => results[index]!.status === 'fulfilled').map((sink) => sink.name);
    }

    /**
     * The bytes of a script at a commit on main, from a freshly fetched mirror. Refuses one that isn't on main,
     * isn't there, or isn't a plain file, such as a link, which would run another file than the one shown.
     */
    private repoScript(commit: string, path: string): Buffer {
        const mirror = this.mirror(commit, true);

        if (spawnSync('git', ['merge-base', '--is-ancestor', commit, 'refs/heads/main'], { cwd: mirror }).status !== 0) {
            throw new Refusal(`${commit.slice(0, 12)} is not on main: only merged scripts run`);
        }

        const entry = spawnSync('git', ['ls-tree', commit, '--', path], { cwd: mirror, encoding: 'utf8' }).stdout.trim();
        const [fileMode, type] = entry.split(/\s+/);

        if (entry === '') {
            throw new Refusal(`there is no ${path} at ${commit.slice(0, 12)}`);
        }

        if (type !== 'blob' || (fileMode !== '100644' && fileMode !== '100755')) {
            throw new Refusal(`${path} at ${commit.slice(0, 12)} isn't a plain file, such as a link: only plain files run`);
        }

        const bytes = git(['cat-file', 'blob', `${commit}:${path}`], mirror);

        if (bytes.toString('latin1').trim() === '') {
            throw new Refusal(`${path} is empty`);
        }

        return bytes;
    }

    /**
     * A mirror of the repository in the state folder. Fetched when asked, so main is current, or when it lacks the
     * commit. git archive ignores the repository's own export attributes, so it unpacks the files as committed.
     */
    private mirror(commit: string, fetch: boolean): string {
        const repo = this.config.repo;

        if (repo === undefined) {
            throw new Refusal('the host config has no repo, so repository scripts are off');
        }

        const mirror = join(this.store.dir, 'repo.git');
        const key = repo.key === undefined ? {} : { GIT_SSH_COMMAND: `ssh -i '${repo.key.replaceAll('\'', '\'\\\'\'')}' -o IdentitiesOnly=yes -o BatchMode=yes` };
        const env = { ...process.env, ...key };

        try {
            if (! fs.existsSync(mirror)) {
                git(['clone', '--quiet', '--mirror', repo.url, mirror], this.store.dir, env);
            } else if (fetch || spawnSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: mirror }).status !== 0) {
                git(['remote', 'update', '--prune'], mirror, env);
            }
        } catch (error) {
            throw new Refusal(`could not fetch the repository: ${error instanceof Error ? error.message : String(error)}`);
        }

        fs.mkdirSync(join(mirror, 'info'), { recursive: true });
        fs.writeFileSync(join(mirror, 'info', 'attributes'), '* -export-subst -export-ignore\n');
        return mirror;
    }
}

function count(n: number, noun: string): string {
    return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function git(args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Buffer {
    const result = spawnSync('git', args, { cwd, env, maxBuffer: 512 * 1024 * 1024 });

    if (result.status !== 0) {
        throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim().slice(0, 300)}`);
    }

    return result.stdout;
}

/**
 * A command or two, all shown in the message: printable ASCII, at most 5 lines of 200 characters, without long runs
 * of spaces that could push a command out of sight.
 */
function checkInline(bytes: Buffer): string {
    const text = bytes.toString('latin1');
    const lines = text.replace(/\n$/, '').split('\n');

    if (text.trim() === '') {
        throw new Refusal('the script is empty');
    }

    if (/[^\n\x20-\x7e]/.test(text)) {
        throw new Refusal('the script may only have printable ASCII and newlines');
    }

    if (lines.length > INLINE_LINES || lines.some((line) => line.length > INLINE_LINE_CHARS)) {
        throw new Refusal(`a script sent this way has at most ${INLINE_LINES} lines of ${INLINE_LINE_CHARS} characters: commit it and use request-repo`);
    }

    if (lines.some((line) => line.trim() === '') || new RegExp(` {${MAX_SPACES + 1}}`).test(text)) {
        throw new Refusal(`the script may not have empty lines, or more than ${MAX_SPACES} spaces in a row`);
    }

    return text;
}

/** stdin, refusing more than max bytes. */
async function readLimited(stream: NodeJS.ReadableStream, max: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;

    for await (const chunk of stream) {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk as Buffer;
        size += buffer.length;

        if (size > max) {
            throw new Refusal(`a script sent this way has at most ${INLINE_LINES} lines of ${INLINE_LINE_CHARS} characters: commit it and use request-repo`);
        }

        chunks.push(buffer);
    }

    return Buffer.concat(chunks);
}

function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}
