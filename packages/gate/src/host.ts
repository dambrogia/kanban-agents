import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import type { Level } from '@kanban-agents/core';
import { createSinks, type Sink } from '@kanban-agents/notify';
import { contentHash, hashSecret, isRequestId, newSecret, parseCode, requestId, secretMatches } from './codes.js';
import type { HostConfig } from './config.js';
import { GateStore, type Content, type GateRequest } from './state.js';

/** Longer scripts belong in the repository, where they can be reviewed. */
const INLINE_BYTES = 3_000;
/** A repository script is shown in the message up to this many lines. */
const SHOWN_LINES = 40;
/** The last lines of a run's output, sent with its result. */
const TAIL_LINES = 20;
/** Wrong codes for one request before it is dead. */
const WRONG_PER_REQUEST = 3;
/** Wrong codes across the host within a day before the gate locks. */
const WRONG_PER_DAY = 10;
const DAY_MS = 24 * 3_600_000;
/** A reset code lasts an hour, and another can be asked for an hour after the last. */
const RESET_MS = 3_600_000;
const RESET_ID = 'RST';
/** Finished, expired, cancelled and dead requests are kept this long. */
const KEEP_MS = 30 * DAY_MS;
/** How long a run waits for another on this host to finish. */
const RUN_WAIT_MS = 15 * 60_000;

const TICKET = /^[A-Z][A-Z0-9]*-[0-9]+$/;
const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const PATH = /^(?!\/)(?!.*(^|\/)\.\.?(\/|$))[A-Za-z0-9._/-]+$/;

const USAGE = `commands:
  request <user|root> [TICKET]                        a script of up to ${INLINE_BYTES} bytes on stdin
  request-repo <user|root> <commit> <path> [TICKET]   a script in the repository, at a commit on main
  run <code>                                          runs an approved request, once
  status <id>
  cancel <id>
  reset [code]                                        asks for a code that lifts a lockout, or uses one`;

/** Refused: shown as REFUSED: <message>, with exit code 2. */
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
};

/**
 * The gate on a host: the SSH forced command of the gate key. A request is described to the owner with a code,
 * such as CM3-M9SK, through the host's own sinks. Whoever brings that code back with run runs it, once, while it
 * hasn't expired. The code only fits that request, so it is safe to hand to whoever runs it.
 */
export async function runHost(options: HostOptions): Promise<number> {
    try {
        return await new Host(options).handle();
    } catch (error) {
        if (error instanceof Refusal) {
            options.stderr.write(`REFUSED: ${error.message}\n`);
            return 2;
        }

        throw error;
    }
}

class Host {
    private readonly config: HostConfig;
    private readonly store: GateStore;
    private readonly sinks: Sink[];
    private readonly now: () => Date;

    constructor(private readonly options: HostOptions) {
        this.config = options.config;
        this.store = options.store;
        this.now = options.now ?? (() => new Date());
        this.sinks = options.sinks ?? createSinks(this.config.notify, { ...process.env, ...this.config.env });
    }

    async handle(): Promise<number> {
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

        if (repo) {
            const [commit, path, ticket, ...extra] = rest;

            if (commit === undefined || path === undefined || extra.length > 0) {
                throw new Refusal(USAGE);
            }

            if (! COMMIT.test(commit)) {
                throw new Refusal('the commit must be a full hash');
            }

            if (! PATH.test(path)) {
                throw new Refusal('the path must be relative, without .. or odd characters');
            }

            content = { kind: 'repo', commit, path };
            ticketArg = ticket;
        } else {
            if (rest.length > 1) {
                throw new Refusal(USAGE);
            }

            content = { kind: 'script', script: checkText(await readLimited(this.options.stdin, INLINE_BYTES), 'the script') };
            ticketArg = rest[0];
        }

        if (ticketArg !== undefined && ! TICKET.test(ticketArg)) {
            throw new Refusal('the ticket must look like OPS-12');
        }

        const ticket = ticketArg ?? null;
        // outside the state lock: fetching can take a while
        const shown = content.kind === 'repo' ? this.repoScript(content.commit, content.path) : content.script;
        const hash = contentHash([this.config.host, mode, ...(content.kind === 'repo' ? ['repo', content.commit, content.path] : ['script', content.script])]);
        const now = this.now();

        const created = await this.store.locked(() => {
            this.expireAndPrune(now);
            const requests = this.store.requests();
            const same = requests.find((found) => found.hash === hash && found.state === 'pending');

            if (same !== undefined) {
                return { request: same, secret: undefined };
            }

            const busy = new Set(requests.filter((found) => found.state === 'pending' || found.state === 'running').map((found) => found.id));
            const id = requestId(hash, (candidate) => busy.has(candidate) || candidate === RESET_ID);

            if (id === undefined) {
                throw new Refusal('too many pending requests: cancel some first');
            }

            const secret = newSecret();
            const request: GateRequest = {
                id, hash, mode, content, ticket,
                secretHash: hashSecret(id, secret),
                state: 'pending',
                wrong: 0,
                from: this.options.from,
                createdAt: now.toISOString(),
                expiresAt: new Date(now.getTime() + this.config.expiryHours * 3_600_000).toISOString(),
                startedAt: null,
                finishedAt: null,
                exitCode: null,
            };
            this.store.save(request);
            return { request, secret };
        });

        const { request, secret } = created;

        if (secret === undefined) {
            this.options.stderr.write(`${request.id} is already waiting for approval, until ${request.expiresAt}. Its code was sent then\n`);
            this.options.stdout.write(`${request.id}\n`);
            return 0;
        }

        const sent = await this.send('action', this.describe(request, secret, shown), request.ticket);

        if (sent.length === 0) {
            // nobody has the code, so the request is no use
            await this.store.locked(() => this.store.remove(request.id));
            throw new Refusal('the code could not be sent to the owner, so nothing was requested. Try again later');
        }

        this.options.stderr.write(`Sent to the owner for approval. Once approved, run it with the code they give: run <code>\n`);
        this.options.stdout.write(`${request.id}\n`);
        return 0;
    }

    /** The message with the code: the code near the top, so a message cut to fit still has it. */
    private describe(request: GateRequest, secret: string, script: string): string {
        const who = request.mode === 'root' ? 'root' : userInfo().username;
        const lines = [
            [this.config.host, request.ticket, `as ${who}`].filter((part) => part !== null).join(' · ') + `, from ${request.from}`,
            `Approve: ${request.id}-${secret}   (expires ${request.expiresAt.slice(0, 16).replace('T', ' ')} UTC)`,
        ];
        const scriptLines = script.replace(/\n$/, '').split('\n');

        if (request.content.kind === 'repo') {
            const { commit, path } = request.content;
            const web = this.config.repo!.web.replace(/\/$/, '');
            const previous = this.store.gate().lastRuns[path];

            lines.push(`${path} at ${commit.slice(0, 12)} on main, ${count(scriptLines.length, 'line')}`, `${web}/blob/${commit}/${path}`);
            lines.push(previous === undefined ? 'First run here'
                : previous === commit ? 'Same as its last run here'
                : `Changes since its last run here: ${web}/compare/${previous}...${commit}`);
            lines.push('', ...scriptLines.slice(0, SHOWN_LINES));

            if (scriptLines.length > SHOWN_LINES) {
                lines.push(`… ${scriptLines.length - SHOWN_LINES} more lines`);
            }
        } else {
            lines.push(`A script of ${count(scriptLines.length, 'line')}:`, '', ...scriptLines);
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

        const request = await this.store.locked(async () => {
            this.expireAndPrune(now);
            const found = code === undefined ? undefined : this.store.request(code.id);

            if (code === undefined || found === undefined) {
                await this.wrongCode(now, undefined);
                throw new Refusal('that code doesn\'t match any request');
            }

            if (found.state !== 'pending') {
                throw new Refusal(`request ${found.id} is ${found.state}${found.state === 'finished' ? `, with exit code ${found.exitCode}: a code runs once` : ''}`);
            }

            if (! secretMatches(found.id, code.secret, found.secretHash)) {
                const dead = await this.wrongCode(now, found);
                throw new Refusal(dead
                    ? `wrong code: request ${found.id} is dead after ${WRONG_PER_REQUEST} wrong codes`
                    : 'wrong code');
            }

            found.state = 'running';
            found.startedAt = now.toISOString();
            this.store.save(found);
            return found;
        });

        let exitCode = 1;
        let tail: string[] = [];
        const release = await this.store.runLock(this.options.runWaitMs ?? RUN_WAIT_MS).catch(async (error: unknown) => {
            await this.finish(request, null, [`didn't start: ${error instanceof Error ? error.message : String(error)}`]);
            throw new Refusal(error instanceof Error ? error.message : String(error));
        });

        try {
            ({ exitCode, tail } = await this.execute(request));
        } finally {
            release();
        }

        await this.finish(request, exitCode, tail);
        return exitCode;
    }

    /** Runs a script from a temporary file, or a repository script from the repository unpacked at its commit. */
    private async execute(request: GateRequest): Promise<{ exitCode: number; tail: string[] }> {
        const workdir = fs.mkdtempSync(join(tmpdir(), 'kanban-gate-'));
        fs.chmodSync(workdir, 0o755);

        try {
            let target: string;

            if (request.content.kind === 'repo') {
                const mirror = this.mirror(request.content.commit);
                const archive = git(['archive', request.content.commit], mirror);
                const unpacked = spawnSync('tar', ['-x', '-C', workdir], { input: archive });

                if (unpacked.status !== 0) {
                    throw new Refusal(`the repository could not be unpacked: ${unpacked.stderr.toString().trim()}`);
                }

                target = request.content.path;
            } else {
                target = join(workdir, 'script.sh');
                fs.writeFileSync(target, request.content.script, { mode: 0o644 });
            }

            const command = request.mode === 'root' ? ['sudo', '-n', 'bash', target] : ['bash', target];
            const lines: string[] = [];
            let partial = '';
            const keep = (chunk: Buffer) => {
                this.options.stdout.write(chunk);
                const text = partial + chunk.toString('utf8');
                const split = text.split('\n');
                partial = split.pop()!;
                lines.push(...split);
                lines.splice(0, Math.max(0, lines.length - TAIL_LINES));
            };

            const exitCode = await new Promise<number>((resolve) => {
                const child = spawn(command[0]!, command.slice(1), { cwd: workdir, stdio: ['ignore', 'pipe', 'pipe'] });
                child.stdout.on('data', keep);
                child.stderr.on('data', keep);
                child.once('error', (error) => {
                    lines.push(`could not start ${command[0]}: ${error.message}`);
                    resolve(127);
                });
                child.once('close', (code, signal) => resolve(code ?? (signal === null ? 1 : 128)));
            });

            if (partial !== '') {
                lines.push(partial);
            }

            return { exitCode, tail: lines.slice(-TAIL_LINES) };
        } finally {
            fs.rmSync(workdir, { recursive: true, force: true });
        }
    }

    private async finish(request: GateRequest, exitCode: number | null, tail: string[]): Promise<void> {
        const at = this.now().toISOString();

        await this.store.locked(() => {
            const current = this.store.request(request.id) ?? request;
            current.state = 'finished';
            current.finishedAt = at;
            current.exitCode = exitCode;
            this.store.save(current);

            if (exitCode !== null && current.content.kind === 'repo') {
                const gate = this.store.gate();
                gate.lastRuns[current.content.path] = current.content.commit;
                this.store.saveGate(gate);
            }
        });

        const output = tail.join('\n').slice(-3_000) || '(no output)';
        await this.send(exitCode === 0 ? 'info' : 'error',
            `${this.config.host}${request.ticket === null ? '' : ` · ${request.ticket}`}: ${request.id} finished with exit code ${exitCode ?? 'none'}\n\n${output}`,
            request.ticket);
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

        const { secretHash: _secretHash, hash: _hash, content, ...shown } = request;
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
    private async wrongCode(now: Date, request: GateRequest | undefined): Promise<boolean> {
        if (request !== undefined) {
            request.wrong += 1;

            if (request.wrong >= WRONG_PER_REQUEST) {
                request.state = 'dead';
                await this.send('warn', `${this.config.host}: request ${request.id} is dead after ${WRONG_PER_REQUEST} wrong codes, from ${this.options.from}`, request.ticket);
            }

            this.store.save(request);
        }

        const gate = this.store.gate();
        gate.failures = [...gate.failures.filter((at) => now.getTime() - Date.parse(at) < DAY_MS), now.toISOString()];

        if (gate.failures.length >= WRONG_PER_DAY && gate.lockedAt === null) {
            gate.lockedAt = now.toISOString();
            await this.send('critical', `${this.config.host}: the gate is locked after ${WRONG_PER_DAY} wrong codes in a day, the last from ${this.options.from}. `
                + 'Nothing runs until it is reset: reset, then reset with the code sent', null);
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

                if (gate.reset !== null && now.getTime() - Date.parse(gate.reset.sentAt) < RESET_MS) {
                    throw new Refusal(`a reset code was sent at ${gate.reset.sentAt}: use it, or ask for another an hour after`);
                }

                const fresh = newSecret();
                gate.reset = {
                    id: RESET_ID,
                    secretHash: hashSecret(RESET_ID, fresh),
                    sentAt: now.toISOString(),
                    expiresAt: new Date(now.getTime() + RESET_MS).toISOString(),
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

        await this.send('warn', `${this.config.host}: the gate is unlocked, from ${this.options.from}`, null);
        this.options.stdout.write('unlocked\n');
        return 0;
    }

    // helpers

    /** Marks pending requests past their time as expired, and deletes old ones. Must run under the state lock. */
    private expireAndPrune(now: Date): void {
        for (const request of this.store.requests()) {
            if (request.state === 'pending' && Date.parse(request.expiresAt) <= now.getTime()) {
                request.state = 'expired';
                this.store.save(request);
            } else if (request.state !== 'pending' && request.state !== 'running' && now.getTime() - Date.parse(request.createdAt) > KEEP_MS) {
                this.store.remove(request.id);
            }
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

    /** The script at a commit on main, from the mirror. Refuses one that isn't on main or isn't there. */
    private repoScript(commit: string, path: string): string {
        const mirror = this.mirror(commit);

        if (spawnSync('git', ['merge-base', '--is-ancestor', commit, 'refs/heads/main'], { cwd: mirror }).status !== 0) {
            throw new Refusal(`${commit.slice(0, 12)} is not on main: only merged scripts run`);
        }

        let script: Buffer;

        try {
            script = git(['show', `${commit}:${path}`], mirror);
        } catch {
            throw new Refusal(`there is no ${path} at ${commit.slice(0, 12)}`);
        }

        return checkText(script, path);
    }

    /** A mirror of the repository in the state folder, fetched unless it already has the commit. */
    private mirror(commit: string): string {
        const repo = this.config.repo;

        if (repo === undefined) {
            throw new Refusal('the host config has no repo, so repository scripts are off');
        }

        const mirror = join(this.store.dir, 'repo.git');
        const env = { ...process.env, ...(repo.key === undefined ? {} : { GIT_SSH_COMMAND: `ssh -i ${repo.key} -o IdentitiesOnly=yes -o BatchMode=yes` }) };
        const has = fs.existsSync(mirror) && spawnSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: mirror }).status === 0;

        try {
            if (! fs.existsSync(mirror)) {
                git(['clone', '--quiet', '--mirror', repo.url, mirror], this.store.dir, env);
            } else if (! has) {
                git(['remote', 'update', '--prune'], mirror, env);
            }
        } catch (error) {
            throw new Refusal(`could not fetch the repository: ${error instanceof Error ? error.message : String(error)}`);
        }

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

/** Only text that shows as it is, so the message can't hide anything: printable ASCII, tabs and newlines. */
function checkText(bytes: Buffer, what: string): string {
    const text = bytes.toString('latin1');

    if (text.trim() === '') {
        throw new Refusal(`${what} is empty`);
    }

    if (/[^\t\n\x20-\x7e]/.test(text)) {
        throw new Refusal(`${what} may only have printable ASCII, tabs and newlines`);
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
            throw new Refusal(`scripts sent this way are at most ${max} bytes: commit it and use request-repo`);
        }

        chunks.push(buffer);
    }

    return Buffer.concat(chunks);
}

