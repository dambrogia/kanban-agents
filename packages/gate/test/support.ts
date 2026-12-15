import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { onTestFinished } from 'vitest';
import type { Level, SinkConfig } from '@kanban-agents/core';
import type { Message, Sink } from '@kanban-agents/notify';
import type { HostConfig } from '#src/config';
import { runHost } from '#src/host';
import { GateStore } from '#src/state';

/** A folder removed after the test. */
export function tempDir(): string {
    const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-gate-test-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/** A sink that records what it gets, and fails while fail is set. */
export class TestSink implements Sink {
    readonly messages: Message[] = [];
    fail = false;

    constructor(readonly name = 'test', readonly levels: Level[] = ['info', 'action', 'warn', 'error', 'critical']) {}

    async send(message: Message): Promise<void> {
        if (this.fail) {
            throw new Error(`${this.name} is down`);
        }

        this.messages.push(message);
    }

    /** The messages at a level. */
    at(level: Level): string[] {
        return this.messages.filter((message) => message.level === level).map((message) => message.message);
    }
}

const notify: SinkConfig[] = [{ type: 'command', name: 'test', levels: ['action'], run: 'true' }];

export function hostConfig(changes: Partial<HostConfig> = {}): HostConfig {
    return { host: 'stage', notify, env: {}, runAs: 'deploy', expiryHours: 48, limits: { wrongPerRequest: 10, wrongPerDay: 30, maxPending: 5, codesPerHour: 10 }, ...changes } as HostConfig;
}

/**
 * A sudo that records its arguments, one call per line, drops -n, -u <user> and --, and runs the rest as this
 * user. Returns its path and what it recorded.
 */
export function fakeSudo() {
    const dir = tempDir();
    const sudo = join(dir, 'sudo');
    const log = join(dir, 'calls');
    fs.writeFileSync(sudo, [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> ${log}`,
        'while [ $# -gt 0 ]; do',
        '    case "$1" in',
        '        -n) shift ;;',
        '        -u) shift 2 ;;',
        '        --) shift; break ;;',
        '        *) break ;;',
        '    esac',
        'done',
        'exec "$@"',
        '',
    ].join('\n'), { mode: 0o755 });

    return { sudo, calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trimEnd().split('\n') : [] };
}

/** A gate on a temp folder, its sinks, a clock the test moves, and a fake sudo. */
export function testGate(changes: Partial<HostConfig> = {}, options: { stdout?: (command: string) => Writable | undefined } = {}) {
    const dir = tempDir();
    const sudo = fakeSudo();
    const store = new GateStore(join(dir, 'state'));
    const sink = new TestSink();
    const sinks: Sink[] = [sink];
    const clock = { now: new Date('2026-06-15T12:00:00.000Z') };
    const config = hostConfig(changes);

    /** One SSH session: the command, and stdin. Returns its exit code and what it printed. */
    const call = async (command: string, stdin = '') => {
        const out = collector();
        const err = collector();
        const code = await runHost({
            command,
            stdin: Readable.from(stdin === '' ? [] : [Buffer.from(stdin)]),
            stdout: options.stdout?.(command) ?? out.stream,
            stderr: err.stream,
            config,
            store,
            from: '10.0.0.9',
            now: () => clock.now,
            sinks,
            runWaitMs: 2_000,
            sudo: sudo.sudo,
        });

        return { code, stdout: out.text(), stderr: err.text() };
    };

    /** Requests a script and returns its ID and the code from the message. */
    const request = async (script = 'echo hello\n', args = 'user OPS-4') => {
        const result = await call(`request ${args}`, script);
        const code = codeIn(sink.at('action').at(-1) ?? '');
        return { ...result, id: result.stdout.trim(), approve: code };
    };

    const advance = (ms: number) => {
        clock.now = new Date(clock.now.getTime() + ms);
    };

    return { dir, store, sink, sinks, clock, config, call, request, advance, sudo };
}

/** The code in an approval message. */
export function codeIn(message: string): string {
    return /Approve: ([0-9A-Z]{3}-[0-9A-Z]{4})/.exec(message)?.[1] ?? '';
}

/** A code with the same ID and another secret. */
export function wrongFor(code: string): string {
    const [id, secret] = code.split('-');
    return `${id}-${secret === '0000' ? '1111' : '0000'}`;
}

export function collector() {
    const chunks: Buffer[] = [];
    const stream = new Writable({
        write(chunk, _encoding, done) {
            chunks.push(Buffer.from(chunk));
            done();
        },
    });

    return { stream, text: () => Buffer.concat(chunks).toString('utf8') };
}

export function emptyStdin(): NodeJS.ReadableStream {
    const stream = new PassThrough();
    stream.end();
    return stream;
}

export function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com' },
    }).trim();
}

/**
 * A bare repository with main and a side branch, and a working clone that pushes to it. Returns a commit function
 * that writes files, commits them on a branch and pushes, and returns the commit.
 */
export function testRepo() {
    const dir = tempDir();
    const bare = join(dir, 'origin.git');
    const work = join(dir, 'work');

    git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
    git(dir, 'clone', '-q', bare, work);
    git(work, 'checkout', '-q', '-b', 'main');

    const commit = (files: Record<string, string>, branch = 'main'): string => {
        const current = git(work, 'symbolic-ref', '--short', 'HEAD');

        if (current !== branch) {
            git(work, 'checkout', '-q', '-B', branch);
        }

        for (const [name, content] of Object.entries(files)) {
            fs.mkdirSync(join(work, name, '..'), { recursive: true });
            fs.writeFileSync(join(work, name), content);
        }

        git(work, 'add', '-A');
        git(work, 'commit', '-q', '-m', `change on ${branch}`);
        git(work, 'push', '-q', 'origin', branch);
        const sha = git(work, 'rev-parse', 'HEAD');

        if (branch !== 'main') {
            git(work, 'checkout', '-q', 'main');
        }

        return sha;
    };

    return { bare, work, commit };
}
