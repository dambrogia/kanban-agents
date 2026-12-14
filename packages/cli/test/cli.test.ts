import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tempBoard } from './support/kanban.js';

const bin = fileURLToPath(new URL('../dist/bin/console.js', import.meta.url));

/** Runs the built CLI from a folder below the config file. */
function setup() {
    const { board, configFile, dir } = tempBoard();
    const cwd = join(dir, 'some/folder');
    fs.mkdirSync(cwd, { recursive: true });

    const { KANBAN_CONFIG, ...env } = process.env;
    const run = (args: string[], options: { input?: string; env?: NodeJS.ProcessEnv; cwd?: string } = {}) => {
        const result = spawnSync(process.execPath, [bin, ...args], {
            cwd: options.cwd ?? cwd, encoding: 'utf8', env: { ...env, ...options.env }, input: options.input ?? '',
        });
        return { code: result.status, out: result.stdout, err: result.stderr };
    };
    const json = (...args: string[]) => {
        const result = run(args);
        expect(result).toMatchObject({ code: 0, err: '' });
        return JSON.parse(result.out);
    };

    return { board, configFile, run, json };
}

describe('cli', () => {
    it('takes a ticket from new to done', () => {
        const { run, json } = setup();
        const created = run(
            ['ticket', 'new', 'DEV', '--title', 'Fix login', '--priority', '1', '--status', 'ready', '--tag', 'size:light, area:ui', '--file', '-'],
            { input: '# Login\n' }
        );
        expect(JSON.parse(created.out)).toMatchObject({ id: 'DEV-1', status: 'ready', tags: { size: 'light', area: 'ui' } });

        expect(json('board', 'peek', 'DEV')).toMatchObject([{ id: 'DEV-1', takenAt: null }]);
        const popped = json('board', 'pop', 'development');
        expect(popped).toMatchObject({ id: 'DEV-1', blocked: false, column: 'todo' });
        expect(fs.readFileSync(popped.path, 'utf8')).toBe('# Login\n');
        expect(json('board', 'pop', 'DEV')).toBeNull();
        expect(json('board', 'pop', 'DEV', '--max-taken=1')).toBeNull();

        expect(json('ticket', 'status', 'DEV-1')).toMatchObject({
            current: 'ready', visits: 1, blocked: false, blockedBy: [],
            edges: { backlog: 'Spec needs more work', 'in-progress': 'Work is starting', cancelled: 'No longer needed' },
        });
        expect(json('ticket', 'move', 'DEV-1', 'in-progress', '--assign=builder', '--take')).toMatchObject({
            assignees: ['builder'], takenAt: expect.any(String),
        });
        expect(json('board', 'pop', 'DEV')).toBeNull();
        json('ticket', 'comment', 'DEV-1', 'halfway', '--author', 'builder');
        json('ticket', 'move', 'DEV-1', 'in-review', '--comment', 'ready', '--author', 'builder');
        json('ticket', 'move', 'DEV-1', 'done');

        expect(json('ticket', 'view', 'DEV-1').log.map((entry: { type: string }) => entry.type))
            .toEqual(['take', 'move', 'comment', 'move', 'move']);
        expect(run(['ticket', 'view', 'DEV-1', '--content']).out).toBe('# Login\n');

        const { attachmentsPath } = json('ticket', 'view', 'DEV-1');
        fs.writeFileSync(join(attachmentsPath, 'plan.md'), 'plan');
        expect(json('ticket', 'view', 'DEV-1').attachments).toEqual([
            { name: 'plan.md', path: join(attachmentsPath, 'plan.md'), bytes: 4, updatedAt: expect.any(String) },
        ]);
    });

    it('edits only what it is given, and clears lists with an empty value', () => {
        const { board, json, run } = setup();
        board.createTicket({ title: 'a', priority: 1, tags: { area: 'ui' }, assignees: ['pm'], content: 'body' });

        expect(json('ticket', 'edit', 'DEV-1', '--title', 'b')).toMatchObject({
            title: 'b', priority: 1, tags: { area: 'ui' }, assignees: ['pm'],
        });
        expect(json('ticket', 'edit', 'DEV-1', '--assign=')).toMatchObject({ title: 'b', assignees: [] });
        expect(board.ticket('DEV-1').content()).toBe('body');
        expect(run(['ticket', 'edit', 'DEV-1', '--tags=x']).code).toBe(1);
        expect(run(['ticket', 'edit', 'DEV-1', '--keywords=x']).code).toBe(1);
    });

    it('adds and removes tags one at a time', () => {
        const { run, json } = setup();
        json('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--tag', 'project:dga', '--tag=env:prod');

        expect(json('ticket', 'tag', 'add', 'DEV-1', '--tag', 'needs', '--value', 'human').tags)
            .toEqual({ project: 'dga', env: 'prod', needs: 'human' });

        const again = run(['ticket', 'tag', 'add', 'DEV-1', '--tag', 'project', '--value', 'gs']);
        expect(again.code).toBe(5);
        expect(again.err).toContain('already has the tag project:dga');
        expect(json('ticket', 'tag', 'add', 'DEV-1', '--tag', 'project', '--value', 'gs', '--overwrite').tags.project).toBe('gs');

        expect(json('ticket', 'tag', 'remove', 'DEV-1', '--tag', 'env').tags).toEqual({ project: 'gs', needs: 'human' });
        expect(run(['ticket', 'tag', 'remove', 'DEV-1', '--tag', 'env']).code).toBe(3);
        expect(run(['ticket', 'tag', 'remove', 'DEV-1', '--tag', 'constructor']).code).toBe(3);

        for (const bad of [
            ['ticket', 'tag', 'add', 'DEV-1', '--tag', 'needs'],
            ['ticket', 'tag', 'add', 'DEV-1', '--value', 'human'],
            ['ticket', 'tag', 'add', 'DEV-1', '--tag', 'a b', '--value', 'c'],
            ['ticket', 'tag', 'add', 'DEV-1', '--tag', 'a', '--value', 'b:c'],
            ['ticket', 'new', 'DEV', '--title', 'b', '--priority', '1', '--tag', 'needs-human'],
            ['ticket', 'new', 'DEV', '--title', 'b', '--priority', '1', '--tag', 'a:b:c'],
            ['ticket', 'new', 'DEV', '--title', 'b', '--priority', '1', '--tag', 'a:b,a:c'],
        ]) {
            expect(run(bad).code).toBe(1);
        }
        // none of the refused tickets were created
        expect(json('board', 'peek', 'DEV', '-n', '5')).toHaveLength(1);
    });

    it('adds and removes keywords', () => {
        const { json } = setup();
        json('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--keywords=login');

        expect(json('ticket', 'keyword', 'add', 'DEV-1', 'Auth, login').keywords).toEqual(['login', 'auth']);
        expect(json('ticket', 'keyword', 'remove', 'DEV-1', 'LOGIN,nope').keywords).toEqual(['auth']);
        expect(json('search', '-k', 'auth').DEV.total).toBe(1);
        expect(json('search', '-k', 'login').DEV.total).toBe(0);
    });

    it('shows only the tickets with all of the given tags', () => {
        const { board, json } = setup();
        board.createTicket({ title: 'a', priority: 1, tags: { project: 'dga', env: 'prod' } });
        board.createTicket({ title: 'b', priority: 1, tags: { project: 'dga' } });
        board.createTicket({ title: 'c', priority: 1, tags: { project: 'gs' } });

        const ids = (...tags: string[]) => json('board', 'view', 'DEV', ...tags)
            .flatMap((column: { tickets: { id: string }[] }) => column.tickets.map((ticket) => ticket.id));

        expect(ids('--tag', 'project:dga')).toEqual(['DEV-1', 'DEV-2']);
        expect(ids('--tag', 'project:dga,env:prod')).toEqual(['DEV-1']);
        expect(ids('--tag', 'project:dga', '--tag', 'env:dev')).toEqual([]);
        expect(json('board', 'view', 'DEV', '--tag', 'project:gs')[0].total).toBe(1);
        expect(ids()).toHaveLength(3);
    });

    it('draws the board', () => {
        const { board, run, json } = setup();
        board.createTicket({ title: 'A title that is | far too long', priority: 1 });
        board.createTicket({ title: 'b', priority: 2 }).take();
        board.createTicket({ title: 'c', priority: 3 });
        board.createTicket({ title: 'd', priority: 4, status: 'ready' }).move('in-progress');

        expect(run(['board', 'view', 'DEV', '--rows', '2', '--table']).out).toBe([
            '| To Do                                  | Active                | Review | Complete |',
            '| -------------------------------------- | --------------------- | ------ | -------- |',
            '| DEV-1 A title that is \\| fa… (backlog) | DEV-4 d (in-progress) |        |          |',
            '| DEV-2 b (backlog, taken)               |                       |        |          |',
            '| +1 more                                |                       |        |          |',
            '',
            'Work in progress: 1 of 3',
            '',
        ].join('\n'));
        expect(json('board', 'view', 'DEV', '--rows', '2')[0]).toMatchObject({
            id: 'todo', total: 3, tickets: [{ id: 'DEV-1' }, { id: 'DEV-2' }],
        });
    });

    it('shows blocked tickets with all their blockers', () => {
        const { board, run, json } = setup();
        [1, 2, 3].forEach((priority) => board.createTicket({ title: 'a', priority }));
        json('ticket', 'block', 'DEV-1', '--by=DEV-2', '--reason=Needs the API');
        json('ticket', 'block', 'DEV-1', '--by=DEV-3');
        json('ticket', 'block', 'DEV-3', '--reason=Waiting on the owner');

        expect(run(['board', 'blocked', 'DEV', '--table']).out).toBe([
            '| Ticket | Blocked by           |',
            '| ------ | -------------------- |',
            '| DEV-1  | DEV-2, DEV-3         |',
            '| DEV-3  | Waiting on the owner |',
            '',
        ].join('\n'));

        json('ticket', 'unblock', 'DEV-3');
        json('ticket', 'unblock', 'DEV-1', '--from=DEV-2');
        expect(json('board', 'blocked', 'DEV')).toMatchObject([{ id: 'DEV-1', blockedBy: [{ ticket: 'DEV-3' }] }]);
    });

    it('lists boards and statuses, and runs the housekeeping', () => {
        const { json } = setup();

        expect(json('board', 'list')).toEqual([
            { id: 'development', prefix: 'DEV', label: 'Development', wip: 0, wipLimit: 3, workflow: null },
        ]);
        expect(json('board', 'statuses', 'DEV')).toHaveLength(6);
        expect(json('board', 'statuses', 'DEV', '--column', 'active')).toMatchObject([
            { id: 'in-progress', column: 'active', start: false, end: false, staleAfterMinutes: 240 },
        ]);
        expect(json('board', 'stale', 'DEV')).toEqual([]);
        expect(json('board', 'archive', '--days=30')).toEqual([]);
        expect(json('board', 'repair', 'DEV')).toEqual([]);
    });

    it('delays tickets, and reports the activity and health of the board', () => {
        const { board, run, json } = setup();
        board.createTicket({ title: 'a', priority: 1, status: 'ready' });

        expect(json('ticket', 'move', 'DEV-1', 'in-progress', '--delay-minutes=15')).toMatchObject({
            waitUntil: expect.any(String), looping: false,
        });
        expect(json('board', 'peek', 'DEV')).toEqual([]);
        expect(json('board', 'health', 'DEV', '--minutes=30')).toMatchObject({ healthy: true, moved: 1, delayed: 1 });
        expect(run(['board', 'view', 'DEV', '--table']).out).toContain('DEV-1 a (in-progress, delayed)');

        json('ticket', 'edit', 'DEV-1', '--delay-minutes=0');
        json('board', 'pop', 'DEV');
        expect(json('board', 'activity', 'DEV', '-n', '1', '--minutes=5')).toMatchObject([{ ticket: 'DEV-1', type: 'take', pulled: true }]);

        json('ticket', 'release', 'DEV-1');
        json('ticket', 'block', 'DEV-1', '--reason=x');
        const unhealthy = run(['board', 'health', 'DEV']);
        expect(unhealthy.code).toBe(6);
        expect(JSON.parse(unhealthy.out)).toMatchObject({ healthy: false, problems: [expect.stringContaining('stuck')] });
    });

    it('searches by keyword', () => {
        const { run, json } = setup();
        json('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--keywords=Login, auth');
        json('ticket', 'new', 'DEV', '--title', 'b', '--priority', '1', '--keywords=sign-up');
        json('ticket', 'keyword', 'add', 'DEV-2', 'sign-in');

        const { path, ...first } = json('search', '-k', 'LOGIN', '-k', 'nope').DEV.tickets[0];
        expect(first).toEqual({ id: 'DEV-1', title: 'a', status: 'backlog', keywords: ['login', 'auth'], archived: false });
        expect(path).toMatch(/ticket\.md$/);
        expect(json('search', '-k', 'auth,sign-in', '--board=DEV', '-n', '1')).toMatchObject({ DEV: { total: 2, tickets: [{ id: 'DEV-2' }] } });

        expect(json('search', 'terms', 'SIGN', '-n', '1')).toEqual({ total: 2, terms: [{ term: 'sign-in', tickets: 1 }] });
        expect(json('search', 'terms', '--board=development').total).toBe(4);
        for (const command of [['search', 'terms', '--board=nope'], ['search', 'build', '--board', 'nope']]) {
            expect(run(command).code).toBe(3);
        }
        expect(run(['search', 'build'])).toEqual({ code: 0, out: '{\n  "DEV": 2\n}\n', err: 'DEV: 2 of 2 tickets\n' });

        expect(run(['search']).err).toContain('give at least one keyword');
        expect(run(['search', '-k', 'two words']).err).toContain('must be letters, digits and dashes');
        expect(run(['search', '-k', 'login', '--board=nope']).code).toBe(3);
        expect(run(['ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--keywords=a|b']).code).toBe(1);
    });

    it('runs boards from a shared workflow, and lists which one', () => {
        const { configFile, json } = setup();
        const value = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        const { columns, wipLimit, ...development } = value.boards.development;
        value.workflows = { delivery: { wipLimit, columns } };
        value.boards = { development: { ...development, workflow: 'delivery' }, shop: { label: 'Shop', prefix: 'SHOP', workflow: 'delivery' } };
        fs.writeFileSync(configFile, JSON.stringify(value));

        expect(json('board', 'list')).toMatchObject([
            { id: 'development', workflow: 'delivery', wipLimit: 3 },
            { id: 'shop', prefix: 'SHOP', workflow: 'delivery', wipLimit: 3 },
        ]);
        json('ticket', 'new', 'SHOP', '--title', 'a', '--priority', '1', '--status', 'ready');
        expect(json('ticket', 'move', 'SHOP-1', 'in-progress')).toMatchObject({ status: 'in-progress', column: 'active' });
    });

    it('peeks and pops across several boards', () => {
        const { board, configFile, json } = setup();
        const value = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        value.boards.ops = { ...value.boards.development, id: 'ops', prefix: 'OPS' };
        fs.writeFileSync(configFile, JSON.stringify(value));
        board.createTicket({ title: 'a', priority: 2 });
        json('ticket', 'new', 'OPS', '--title', 'digest', '--priority', '1');

        expect(json('board', 'peek', 'DEV', 'ops', '-n', '5').map(({ id }: { id: string }) => id)).toEqual(['OPS-1', 'DEV-1']);
        expect(json('board', 'pop', 'DEV', 'OPS', '--max-taken=1')).toMatchObject({ id: 'OPS-1' });
        expect(json('board', 'pop', 'DEV', 'OPS', '--max-taken=1')).toBeNull();
        expect(json('board', 'pop', 'DEV', '--max-taken=1')).toMatchObject({ id: 'DEV-1' });
    });

    it('holds, commits and aborts', () => {
        const { board, run, json } = setup();
        board.createTicket({ title: 'a', priority: 1, status: 'ready' });
        json('board', 'pop', 'DEV');
        json('ticket', 'hold', 'DEV-1', '--by', 'run-1');

        expect(json('ticket', 'move', 'DEV-1', 'in-progress')).toMatchObject({ status: 'ready', pendingMove: { to: 'in-progress' } });
        expect(json('ticket', 'status', 'DEV-1')).toMatchObject({ current: 'ready', hold: { by: 'run-1' }, pendingMove: { to: 'in-progress' } });
        json('ticket', 'heartbeat', 'DEV-1', '--author', 'run-1');
        expect(json('ticket', 'commit', 'DEV-1')).toMatchObject({ status: 'in-progress', hold: null });

        json('board', 'pop', 'DEV');
        json('ticket', 'hold', 'DEV-1', '--by', 'run-2');
        expect(run(['ticket', 'hold', 'DEV-1', '--by', 'run-3']).code).toBe(5);
        expect(run(['ticket', 'release', 'DEV-1']).code).toBe(5);
        expect(json('ticket', 'abort', 'DEV-1', '--reason', 'tests failed')).toMatchObject({ status: 'in-progress', takenAt: null, hold: null });
        expect(run(['ticket', 'commit', 'DEV-1']).code).toBe(5);
    });

    it('uses a different exit code for each kind of failure', () => {
        const { board, configFile, run } = setup();
        board.createTicket({ title: 'a', priority: 1, status: 'ready' }).block({ reason: 'x' });
        board.createTicket({ title: 'b', priority: 1, status: 'ready' });

        expect(run(['ticket', 'move', 'DEV-2', 'done'])).toEqual({
            code: 2, out: '', err: 'error: DEV-2: ready -> done is not allowed; allowed: backlog, in-progress, cancelled\n',
        });
        expect(run(['ticket', 'move', 'DEV-1', 'in-progress']).code).toBe(2);
        for (let i = 0; i < 4; i++) {
            board.createTicket({ title: 'c', priority: 1, status: 'ready' });
        }
        ['DEV-3', 'DEV-4', 'DEV-5'].forEach((id) => board.ticket(id).move('in-progress'));
        expect(run(['ticket', 'move', 'DEV-6', 'in-progress']).code).toBe(2);
        expect(run(['ticket', 'view', 'DEV-9']).code).toBe(3);
        expect(run(['ticket', 'view', 'OPS-1']).code).toBe(3);
        expect(run(['board', 'view', 'nope']).code).toBe(3);
        expect(run(['ticket', 'move', 'DEV-2', 'in-progress', '--from', 'backlog']).code).toBe(5);
        expect(run(['ticket', 'new', 'DEV', '--title', 'a', '--priority', 'high']).code).toBe(1);

        expect(run(['board', 'list'], { cwd: '/' }).code).toBe(4);
        expect(run(['board', 'list'], { cwd: '/', env: { KANBAN_CONFIG: configFile } }).code).toBe(0);
        expect(run(['-c', configFile, 'board', 'list'], { cwd: '/' }).code).toBe(0);
        fs.writeFileSync(configFile, '{}');
        expect(run(['board', 'list']).code).toBe(4);
    });
});
