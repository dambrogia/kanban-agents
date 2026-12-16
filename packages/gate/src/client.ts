import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';

export const CLIENT_USAGE = `Usage:
  kanban-gate <host> request [--root] [--ticket T] -c '<command>'   a command or two
  kanban-gate <host> request [--root] [--ticket T] -                a short script on stdin, up to 3000 bytes
  kanban-gate <host> request [--root] [--ticket T] --repo <path>    a script committed on main, run from the repository
  kanban-gate <host> run <code>         runs the request the owner approved, with the code they gave, once
  kanban-gate <host> status <id>
  kanban-gate <host> cancel <id>
  kanban-gate <host> reset [code]       asks for a code that unlocks the gate, or uses it

request prints the request's ID, such as CM3, and the owner gets its code, such as CM3-M9SK. Block the ticket on
the owner ("approve CM3 on stage"); once they approve, they give the code, and run uses it. It runs as the user the
gate's key logs in as, or as root with --root. Repository scripts are linked in the owner's message; -c and - are for a
command or two, up to 5 lines.

Exit codes: 125 the host refused, 255 ssh failed, 1 a usage error, or the request couldn't be put together; run's is otherwise the script's own.

Environment:
  KANBAN_GATE_HOSTS   a JSON file of hosts and their SSH targets, { "stage": "deploy@stage.example.com" }
                      (default ~/.config/kanban-gate/hosts.json)
  KANBAN_GATE_KEY     the SSH key of the gate (default ~/.ssh/kanban-gate)
  KANBAN_TICKET       the ticket, when --ticket isn't given`;

export type ClientOptions = {
    args: string[];
    env: NodeJS.ProcessEnv;
    stdin: NodeJS.ReadableStream;
    stdout: Writable;
    stderr: Writable;
    /** The repository that --repo scripts are in. */
    cwd: string;
};

class UsageError extends Error {}
/** The arguments were fine, but the request couldn't be put together on dev: the usage wouldn't help. */
class PrepareError extends Error {}

/** kanban-gate <host> …: sends the command to the host's gate over SSH, and passes its output and exit code on. */
export async function runClient(options: ClientOptions): Promise<number> {
    try {
        const { target, command, input } = prepare(options);
        return await ssh(options, target, command, input);
    } catch (error) {
        if (error instanceof UsageError) {
            options.stderr.write(`error: ${error.message}\n\n${CLIENT_USAGE}\n`);
            return 1;
        }

        if (error instanceof PrepareError) {
            options.stderr.write(`error: ${error.message}\n`);
            return 1;
        }

        throw error;
    }
}

/** What the host reads on stdin: nothing, this text, or the client's own stdin. */
type Input = undefined | { text: string } | 'stdin';

function prepare({ args, env, cwd }: ClientOptions): { target: string; command: string; input: Input } {
    const [host, name, ...rest] = args;

    if (host === undefined || name === undefined) {
        throw new UsageError('give a host and a command');
    }

    const target = hostTarget(host, env);

    switch (name) {
        case 'run':
        case 'status':
        case 'cancel':
            if (rest.length !== 1 || ! /^[A-Za-z0-9 -]+$/.test(rest[0]!)) {
                throw new UsageError(`${name} takes one ${name === 'run' ? 'code' : 'ID'}`);
            }

            return { target, command: `${name} ${rest[0]!.replace(/\s/g, '')}`, input: undefined };
        case 'reset':
            if (rest.length > 1 || (rest[0] !== undefined && ! /^[A-Za-z0-9-]+$/.test(rest[0]))) {
                throw new UsageError('reset takes at most a code');
            }

            return { target, command: ['reset', ...rest].join(' '), input: undefined };
        case 'request':
            return { target, ...request(rest, env, cwd) };
        default:
            throw new UsageError(`unknown command ${name}`);
    }
}

function request(args: string[], env: NodeJS.ProcessEnv, cwd: string): { command: string; input: Input } {
    let mode = 'user';
    let ticket = env.KANBAN_TICKET || undefined;
    let what: { kind: 'command'; text: string } | { kind: 'stdin' } | { kind: 'repo'; path: string } | undefined;

    for (let index = 0; index < args.length; index++) {
        const arg = args[index]!;

        if (arg === '--root') {
            mode = 'root';
        } else if (arg === '--ticket' && args[index + 1] !== undefined) {
            ticket = args[++index];
        } else if (arg === '-c' && args[index + 1] !== undefined && what === undefined) {
            what = { kind: 'command', text: args[++index]! };
        } else if (arg === '-' && what === undefined) {
            what = { kind: 'stdin' };
        } else if (arg === '--repo' && args[index + 1] !== undefined && what === undefined) {
            what = { kind: 'repo', path: args[++index]! };
        } else {
            throw new UsageError(`unexpected ${arg}`);
        }
    }

    if (what === undefined) {
        throw new UsageError('give -c, - or --repo');
    }

    if (ticket !== undefined && ! /^[A-Z][A-Z0-9]*-[0-9]+$/.test(ticket)) {
        throw new UsageError('the ticket must look like OPS-12');
    }

    const suffix = ticket === undefined ? '' : ` ${ticket}`;

    if (what.kind === 'repo') {
        const commit = mainCommit(cwd, what.path);
        return { command: `request-repo ${mode} ${commit} ${what.path}${suffix}`, input: undefined };
    }

    // the host reads the script from stdin
    return { command: `request ${mode}${suffix}`, input: what.kind === 'command' ? { text: `${what.text}\n` } : 'stdin' };
}

/** What is on main now, after fetching it. The host checks the script is there again, and runs that commit. */
function mainCommit(cwd: string, path: string): string {
    if (! /^(?!\/)(?!.*(^|\/)\.\.?(\/|$))[A-Za-z0-9._/-]+$/.test(path)) {
        throw new UsageError('the path must be relative to the repository, without .. or odd characters');
    }

    const git = (...args: string[]) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    const fetched = git('fetch', '-q', 'origin', 'main');

    if (fetched.status !== 0) {
        throw new PrepareError(`could not fetch origin main: ${fetched.stderr.trim()}`);
    }

    const commit = git('rev-parse', 'origin/main').stdout.trim();

    if (git('cat-file', '-e', `${commit}:${path}`).status !== 0) {
        throw new PrepareError(`${path} is not on origin/main: commit it, and let it be merged first`);
    }

    return commit;
}

/** The SSH target of a host, from the hosts file. */
function hostTarget(host: string, env: NodeJS.ProcessEnv): string {
    const file = env.KANBAN_GATE_HOSTS || join(homedir(), '.config', 'kanban-gate', 'hosts.json');
    let hosts: Record<string, unknown>;

    try {
        hosts = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch (error) {
        throw new PrepareError(`can't read the hosts file ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }

    const target = hosts[host];

    if (typeof target !== 'string' || target === '') {
        throw new PrepareError(`no host ${host} in ${file}: it has ${Object.keys(hosts).join(', ') || 'none'}`);
    }

    return target;
}

/**
 * ssh, with the gate key only and no prompts. KANBAN_GATE_SSH replaces the ssh program, for tests: it gets the same
 * arguments.
 */
function ssh(options: ClientOptions, target: string, command: string, input: Input): Promise<number> {
    const key = options.env.KANBAN_GATE_KEY || join(homedir(), '.ssh', 'kanban-gate');
    const program = options.env.KANBAN_GATE_SSH || 'ssh';
    const args = ['-i', key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=30', target, command];

    return new Promise((resolve) => {
        const child = spawn(program, args, { env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
        child.stdout.pipe(options.stdout, { end: false });
        child.stderr.pipe(options.stderr, { end: false });

        if (input === undefined) {
            child.stdin.end();
        } else if (input === 'stdin') {
            options.stdin.pipe(child.stdin);
        } else {
            child.stdin.end(input.text);
        }

        child.once('error', (error) => {
            options.stderr.write(`error: could not start ${program}: ${error.message}\n`);
            resolve(1);
        });
        child.once('close', (code) => resolve(code ?? 1));
    });
}
