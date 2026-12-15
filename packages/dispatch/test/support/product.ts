import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished } from 'vitest';
import { spawnTestServer } from '@kanban-agents/server/testing';
import { loadConfig, type Config } from '#src/config';
import { Kanban } from '#src/kanban';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const core = here('../../../core');

// the dispatcher and the fake agent both find kanban on the PATH, as they would in a product
process.env.PATH = `${here('../../../../node_modules/.bin')}:${process.env.PATH}`;

export type Product = {
    config: Config;
    /** The server's URL, and the tokens of the owner and of this dispatcher, which is called dispatch-test. */
    url: string;
    human: string;
    dispatcher: string;
    /** The board config file, which board() applies to the server. */
    boardFile: string;
    kanban: Kanban;
    repo: string;
    hookLog: string;
    /** Sets what the agent does in a status, as "DO:" lines. */
    prompt: (column: string, status: string, ...lines: string[]) => void;
    /** Writes the workflow's statuses.json. */
    statuses: (settings: unknown) => void;
    /** Changes the board config, and applies it to the server. */
    board: (change: (config: any) => void) => void;
    git: (...args: string[]) => string;
    /** Runs kanban as the owner, outside the dispatcher. */
    cli: (...args: string[]) => any;
    /** The same, with its output as text, and stdin if the last argument is { input }. */
    cliRaw: (...args: (string | { input: string })[]) => string;
    /** A ticket's markdown, through kanban. */
    content: (id: string) => string;
    /** Changes hooks in the config file, which the supervisors read themselves. */
    hook: (name: string, command: string) => void;
    /** The server's process, which a fake agent can stop with "DO: stop-server". */
    serverPid: () => number;
    /** Stops the server, keeping its database. */
    stopServer: () => Promise<void>;
    /** Starts a server on the same database, at a new URL that this process's KANBAN_URL points at. */
    restartServer: () => Promise<void>;
    /**
     * Shares main through a bare origin, and returns a second clone of it that stands in for the other user's dispatcher.
     * other() runs git there.
     */
    addRemote: () => { origin: string; otherDir: string; other: (...args: string[]) => string };
};

/**
 * A product repo with boards DEV and OPS on a shared workflow made from the example's columns, prompts per status, hooks that log to a file,
 * and the fake agent instead of claude. A kanban server runs in its own process, because the dispatcher calls kanban synchronously.
 * This process gets KANBAN_URL and the dispatcher's KANBAN_TOKEN, as a dispatcher's user would, until the test ends.
 */
export async function product(settings: Record<string, unknown> = {}): Promise<Product> {
    const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-dispatch-'));
    onTestFinished(() => process.env.KEEP_TEST_DIR ? console.log(dir) : fs.rmSync(dir, { recursive: true, force: true }));

    let server = await spawnTestServer();
    const first = server;
    const saved = { url: process.env.KANBAN_URL, token: process.env.KANBAN_TOKEN };
    process.env.KANBAN_URL = server.url;
    process.env.KANBAN_TOKEN = server.dispatcher;
    onTestFinished(async () => {
        restore('KANBAN_URL', saved.url);
        restore('KANBAN_TOKEN', saved.token);
        await server.close();
        await first.close();
    });
    // the owner's environment, read at each call, so it follows a restarted server
    const owner: NodeJS.ProcessEnv = { ...process.env, KANBAN_URL: server.url, KANBAN_TOKEN: server.human };

    const repo = join(dir, 'repo');
    const hookLog = join(dir, 'hooks.log');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');

    const board = JSON.parse(fs.readFileSync(join(core, 'example.config.json'), 'utf8'));
    const { columns, wipLimit, ...development } = board.boards.development;
    board.workflows = { delivery: { wipLimit, columns } };
    board.boards = {
        development: { ...development, workflow: 'delivery' },
        ops: { label: 'Ops', prefix: 'OPS', workflow: 'delivery' },
    };
    const boardFile = join(dir, 'kanban.config.json');
    const applyBoard = () => execFileSync('kanban', ['config', 'apply', boardFile], { encoding: 'utf8', env: owner });
    fs.writeFileSync(boardFile, JSON.stringify(board, null, 2));
    applyBoard();
    fs.writeFileSync(join(repo, '.gitignore'), '.kanban-dispatch/\n');
    fs.writeFileSync(join(repo, 'shared.txt'), 'base\n');

    const prompt = (column: string, status: string, ...lines: string[]) => {
        fs.mkdirSync(join(repo, 'workflows/delivery', column), { recursive: true });
        fs.writeFileSync(join(repo, 'workflows/delivery', column, `${status}.md`), [`Ticket {{TICKET}} on {{BOARD}} ({{PROJECT}}) in {{STATUS}}.`, ...lines, ''].join('\n'));
    };
    prompt('todo', 'ready', 'DO: write work.txt done', 'DO: move in-progress');

    const log = (name: string) => `echo "${name} $KANBAN_TICKET $KANBAN_STATUS \${KANBAN_RUN_EXIT:-}" >> ${hookLog}`;
    // the dispatcher's own folder, outside the repo, as the README suggests
    const dispatchDir = join(dir, 'dispatch');
    fs.mkdirSync(dispatchDir);
    fs.writeFileSync(join(dispatchDir, 'kanban-dispatch.json'), JSON.stringify({
        repo: '../repo',
        groups: [{ boards: ['DEV', 'OPS'], maxTaken: 2 }],
        // the prompts may stay in the repo
        promptsDir: '../repo/workflows',
        hooks: { setup: log('setup'), after: log('after'), afterMerge: log('afterMerge'), notify: `echo "notify $KANBAN_NOTIFY_LEVEL $KANBAN_NOTIFY_MESSAGE" >> ${hookLog}` },
        conflicts: { board: 'OPS', status: 'ready' },
        runner: { command: process.execPath, args: [here('./fake-claude.mjs')] },
        // what the tests hand the fake agent and the fake sudo, besides the defaults
        passEnv: ['ANTHROPIC_*', 'CLAUDE_*', 'TEST_*', 'SUDO_LOG'],
        ...settings,
    }, null, 2));

    git('add', '-A');
    git('commit', '-q', '-m', 'start');

    const config = loadConfig(join(dispatchDir, 'kanban-dispatch.json'));
    const cli = (...args: string[]) => JSON.parse(execFileSync('kanban', args, { encoding: 'utf8', env: owner }));
    const cliRaw = (...args: (string | { input: string })[]) => {
        const last = args.at(-1);
        const input = typeof last === 'object' ? last.input : '';
        return execFileSync('kanban', args.filter((arg): arg is string => typeof arg === 'string'), { encoding: 'utf8', env: owner, input });
    };
    const content = (id: string) => execFileSync('kanban', ['ticket', 'view', id, '--content'], { encoding: 'utf8', env: owner });

    const change = (fn: (settings: any) => void) => {
        const settings = JSON.parse(fs.readFileSync(config.file, 'utf8'));
        fn(settings);
        fs.writeFileSync(config.file, JSON.stringify(settings, null, 2));
        result.config = loadConfig(config.file);
    };

    const result: Product = {
        config, url: server.url, human: server.human, dispatcher: server.dispatcher, boardFile,
        kanban: new Kanban(config), repo, hookLog, prompt, git, cli, cliRaw, content,
        statuses: (settings) => fs.writeFileSync(join(repo, 'workflows/delivery/statuses.json'), JSON.stringify(settings)),
        board: (change) => {
            const value = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
            change(value);
            fs.writeFileSync(boardFile, JSON.stringify(value));
            applyBoard();
        },
        hook: (name, command) => change((settings) => { settings.hooks[name] = command; }),
        serverPid: () => server.pid,
        stopServer: () => server.stop(),
        restartServer: async () => {
            await server.stop();
            server = await spawnTestServer(undefined, { dir: first.dir });
            process.env.KANBAN_URL = server.url;
            owner.KANBAN_URL = server.url;
            result.url = server.url;
        },
        addRemote: () => {
            const origin = join(dir, 'origin.git');
            const otherDir = join(dir, 'other');
            execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
            git('remote', 'add', 'origin', origin);
            git('push', '-q', 'origin', 'main');
            execFileSync('git', ['clone', '-q', origin, otherDir]);

            const other = (...args: string[]) => execFileSync('git', args, { cwd: otherDir, encoding: 'utf8' });
            other('config', 'user.email', 'other@example.com');
            other('config', 'user.name', 'other');
            change((settings) => { settings.remote = 'origin'; });

            return { origin, otherDir, other };
        },
    };

    return result;
}

/** A notification in the server's outbox. */
export type Notified = { key: string; level: string; message: string; ticket?: string; delivered: string[] };

/** What the server's outbox has, oldest first: everything the dispatcher and the server told people. */
export async function notifications(product: Product): Promise<Notified[]> {
    const response = await fetch(`${product.url}/admin/outbox?limit=500`, { headers: { Authorization: `Bearer ${product.human}` } });

    if (! response.ok) {
        throw new Error(`GET /admin/outbox: ${response.status} ${await response.text()}`);
    }

    return (await response.json() as Notified[]).reverse();
}

/** The same, as "<level> <message>" lines. */
export const notified = async (product: Product) => (await notifications(product)).map(({ level, message }) => `${level} ${message}`);

export const hooks = (product: Product) =>
    fs.existsSync(product.hookLog) ? fs.readFileSync(product.hookLog, 'utf8').trim().split('\n').map((line) => line.trim()) : [];

function restore(name: string, value: string | undefined): void {
    if (value === undefined) {
        delete process.env[name];
    } else {
        process.env[name] = value;
    }
}
