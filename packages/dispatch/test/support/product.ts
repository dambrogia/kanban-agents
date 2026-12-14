import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished } from 'vitest';
import { loadConfig, type Config } from '#src/config';
import { Kanban } from '#src/kanban';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const core = here('../../../core');

// the dispatcher and the fake agent both find kanban on the PATH, as they would in a product
process.env.PATH = `${here('../../../../node_modules/.bin')}:${process.env.PATH}`;

export type Product = {
    config: Config;
    kanban: Kanban;
    repo: string;
    hookLog: string;
    /** Sets what the agent does in a status, as "DO:" lines. */
    prompt: (column: string, status: string, ...lines: string[]) => void;
    /** Writes the workflow's statuses.json. */
    statuses: (settings: unknown) => void;
    /** Changes the board config, which kanban reads on every call. */
    board: (change: (config: any) => void) => void;
    git: (...args: string[]) => string;
    /** Runs kanban as a person would, outside the dispatcher. */
    cli: (...args: string[]) => any;
    /** A ticket's markdown, through kanban. */
    content: (id: string) => string;
    /** Changes hooks in the config file, which the supervisors read themselves. */
    hook: (name: string, command: string) => void;
    /**
     * Shares main through a bare origin, and returns a second clone of it that stands in for the other user's dispatcher.
     * other() runs git there.
     */
    addRemote: () => { origin: string; otherDir: string; other: (...args: string[]) => string };
};

/**
 * A product repo with boards DEV and OPS on a shared workflow made from the example's columns, prompts per status, hooks that log to a file,
 * and the fake agent instead of claude.
 */
export function product(settings: Record<string, unknown> = {}): Product {
    const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-dispatch-'));
    onTestFinished(() => process.env.KEEP_TEST_DIR ? console.log(dir) : fs.rmSync(dir, { recursive: true, force: true }));

    const repo = join(dir, 'repo');
    const hookLog = join(dir, 'hooks.log');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');

    const board = JSON.parse(fs.readFileSync(join(core, 'example.config.json'), 'utf8'));
    board.root = join(dir, 'board');
    const { columns, wipLimit, ...development } = board.boards.development;
    board.workflows = { delivery: { wipLimit, columns } };
    board.boards = {
        development: { ...development, workflow: 'delivery' },
        ops: { label: 'Ops', prefix: 'OPS', workflow: 'delivery' },
    };
    fs.writeFileSync(join(repo, 'kanban.config.json'), JSON.stringify(board, null, 2));
    fs.writeFileSync(join(repo, '.gitignore'), '.kanban-dispatch/\n');
    fs.writeFileSync(join(repo, 'shared.txt'), 'base\n');

    const prompt = (column: string, status: string, ...lines: string[]) => {
        fs.mkdirSync(join(repo, 'workflows/delivery', column), { recursive: true });
        fs.writeFileSync(join(repo, 'workflows/delivery', column, `${status}.md`), [`Ticket {{TICKET}} on {{BOARD}} ({{PROJECT}}) in {{STATUS}}.`, ...lines, ''].join('\n'));
    };
    prompt('todo', 'ready', 'DO: write work.txt done', 'DO: move in-progress');

    const log = (name: string) => `echo "${name} $KANBAN_TICKET $KANBAN_STATUS \${KANBAN_RUN_EXIT:-}" >> ${hookLog}`;
    fs.writeFileSync(join(repo, 'kanban-dispatch.json'), JSON.stringify({
        kanbanConfig: './kanban.config.json',
        groups: [{ boards: ['DEV', 'OPS'], maxTaken: 2 }],
        promptsDir: './workflows',
        hooks: { setup: log('setup'), after: log('after'), afterMerge: log('afterMerge'), notify: `echo "notify $KANBAN_NOTIFY_LEVEL $KANBAN_NOTIFY_MESSAGE" >> ${hookLog}` },
        conflicts: { board: 'OPS', status: 'ready' },
        runner: { command: process.execPath, args: [here('./fake-claude.mjs')] },
        ...settings,
    }, null, 2));

    git('add', '-A');
    git('commit', '-q', '-m', 'start');

    const config = loadConfig(join(repo, 'kanban-dispatch.json'));
    const cli = (...args: string[]) => JSON.parse(execFileSync('kanban', args, {
        encoding: 'utf8',
        env: { ...process.env, KANBAN_CONFIG: config.kanbanConfig },
    }));

    const content = (id: string) => execFileSync('kanban', ['ticket', 'view', id, '--content'], {
        encoding: 'utf8',
        env: { ...process.env, KANBAN_CONFIG: config.kanbanConfig },
    });

    const change = (fn: (settings: any) => void) => {
        const settings = JSON.parse(fs.readFileSync(config.file, 'utf8'));
        fn(settings);
        fs.writeFileSync(config.file, JSON.stringify(settings, null, 2));
        result.config = loadConfig(config.file);
    };

    const result: Product = {
        config, kanban: new Kanban(config), repo, hookLog, prompt, git, cli, content,
        statuses: (settings) => fs.writeFileSync(join(repo, 'workflows/delivery/statuses.json'), JSON.stringify(settings)),
        board: (change) => {
            const value = JSON.parse(fs.readFileSync(config.kanbanConfig, 'utf8'));
            change(value);
            fs.writeFileSync(config.kanbanConfig, JSON.stringify(value));
        },
        hook: (name, command) => change((settings) => { settings.hooks[name] = command; }),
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

export const hooks = (product: Product) =>
    fs.existsSync(product.hookLog) ? fs.readFileSync(product.hookLog, 'utf8').trim().split('\n').map((line) => line.trim()) : [];
