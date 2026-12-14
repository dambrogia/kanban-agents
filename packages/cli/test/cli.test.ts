import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tempKanban } from './support/kanban.js';

const bin = fileURLToPath(new URL('../dist/bin/console.js', import.meta.url));

/** Runs the built CLI from a folder below the config file. kanban works on the same database directly. */
function setup() {
    const { kanban, configFile, dir } = tempKanban();
    const cwd = join(dir, 'some/folder');
    fs.mkdirSync(cwd, { recursive: true });

    const { KANBAN_CONFIG, KANBAN_DATABASE, ...env } = process.env;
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

    return { kanban, configFile, dir, run, json };
}

describe('cli', () => {
    it('takes a ticket from new to done', () => {
        const { run, json } = setup();
        const created = run(
            ['ticket', 'new', 'DEV', '--title', 'Fix login', '--priority', '1', '--status', 'ready', '--tag', 'size:light, area:ui', '--file', '-', '--author', 'pm'],
            { input: '# Login\n' }
        );
        expect(JSON.parse(created.out)).toMatchObject({ id: 'DEV-1', status: 'ready', tags: { size: 'light', area: 'ui' }, createdBy: 'pm', version: 1 });
        expect(JSON.parse(created.out)).not.toHaveProperty('content');

        expect(json('board', 'peek', 'DEV')).toMatchObject([{ id: 'DEV-1', takenAt: null }]);
        const popped = json('board', 'pop', 'development');
        expect(popped).toMatchObject({ id: 'DEV-1', blocked: false, column: 'todo', archived: false });
        expect(popped).not.toHaveProperty('path');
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
            .toEqual(['create', 'take', 'move', 'comment', 'move', 'move']);
        expect(run(['ticket', 'view', 'DEV-1', '--content']).out).toBe('# Login\n');
    });

    it('attaches, prints, saves and detaches files', () => {
        const { dir, run, json } = setup();
        json('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1');
        const file = join(dir, 'plan.md');
        fs.writeFileSync(file, '# Plan\n');

        expect(json('ticket', 'attach', 'DEV-1', file)).toMatchObject({ name: 'plan.md', bytes: 7, isText: true });
        expect(json('ticket', 'attach', 'DEV-1', '-', '--name', 'shots/1.png')).toMatchObject({ name: 'shots/1.png', bytes: 0 });
        expect(run(['ticket', 'attach', 'DEV-1', '-']).code).toBe(1);
        expect(run(['ticket', 'attach', 'DEV-1', file, '--name', '../up.md']).code).toBe(1);
        expect(json('ticket', 'view', 'DEV-1').attachments.map((info: { name: string }) => info.name)).toEqual(['plan.md', 'shots/1.png']);

        expect(run(['ticket', 'attachment', 'DEV-1', 'plan.md'])).toEqual({ code: 0, out: '# Plan\n', err: '' });
        const out = join(dir, 'out/plan.md');
        expect(run(['ticket', 'attachment', 'DEV-1', 'plan.md', '--out', out]).code).toBe(0);
        expect(fs.readFileSync(out, 'utf8')).toBe('# Plan\n');
        expect(run(['ticket', 'attachment', 'DEV-1', 'nope.md']).code).toBe(3);

        expect(json('ticket', 'detach', 'DEV-1', 'plan.md').map((info: { name: string }) => info.name)).toEqual(['shots/1.png']);
        expect(run(['ticket', 'detach', 'DEV-1', 'plan.md']).code).toBe(3);
    });

    it('edits only what it is given, and clears lists with an empty value', async () => {
        const { kanban, json, run } = setup();
        await kanban.createTicket('DEV', { title: 'a', priority: 1, tags: { area: 'ui' }, assignees: ['pm'], content: 'body' });

        expect(json('ticket', 'edit', 'DEV-1', '--title', 'b')).toMatchObject({
            title: 'b', priority: 1, tags: { area: 'ui' }, assignees: ['pm'],
        });
        expect(json('ticket', 'edit', 'DEV-1', '--assign=')).toMatchObject({ title: 'b', assignees: [] });
        expect((await kanban.ticket('DEV-1')).ticket.content).toBe('body');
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

    it('searches the words of tickets, best match first', async () => {
        const { kanban, run, json } = setup();
        await kanban.createTicket('DEV', { title: 'Login fails', priority: 1, content: 'Times out on single sign on.' });
        await kanban.createTicket('DEV', { title: 'Billing', priority: 1, content: 'No login after the billing change.' });
        json('ticket', 'new', 'DEV', '--title', 'Old login', '--priority', '1', '--status', 'ready');
        json('ticket', 'move', 'DEV-3', 'cancelled');

        const ids = (...args: string[]) => json('search', ...args).hits.map((hit: { id: string }) => hit.id);

        expect(json('search', 'LOGIN')).toMatchObject({
            total: 3,
            hits: expect.arrayContaining([{ id: 'DEV-2', board: 'development', title: 'Billing', status: 'backlog', archived: false, snippet: expect.stringContaining('[login]') }]),
        });
        expect(ids('login', 'billing')).toEqual(['DEV-2']);
        expect(ids('"sign on"')).toEqual(['DEV-1']);
        // after --, so -words are not read as options
        expect(ids('--', 'login', '-billing', '-"sign on"')).toEqual(['DEV-3']);
        expect(json('search', 'login', '-n', '1')).toMatchObject({ total: 3, hits: [expect.anything()] });
        expect(json('search', 'login', '--board=DEV').total).toBe(3);

        await kanban.archive(undefined, 0);
        expect(ids('old')).toEqual(['DEV-3']);
        expect(ids('old', '--no-archived')).toEqual([]);

        expect(run(['search']).code).toBe(1);
        expect(run(['search', '-billing']).code).toBe(1);
        expect(run(['search', '--', '-billing']).err).toContain('at least one word');
        expect(run(['search', 'login', '--board=nope']).code).toBe(3);
    });

    it('shows only the tickets with all of the given tags', async () => {
        const { kanban, json } = setup();
        await kanban.createTicket('DEV', { title: 'a', priority: 1, tags: { project: 'dga', env: 'prod' } });
        await kanban.createTicket('DEV', { title: 'b', priority: 1, tags: { project: 'dga' } });
        await kanban.createTicket('DEV', { title: 'c', priority: 1, tags: { project: 'gs' } });

        const ids = (...tags: string[]) => json('board', 'view', 'DEV', ...tags)
            .flatMap((column: { tickets: { id: string }[] }) => column.tickets.map((ticket) => ticket.id));

        expect(ids('--tag', 'project:dga')).toEqual(['DEV-1', 'DEV-2']);
        expect(ids('--tag', 'project:dga,env:prod')).toEqual(['DEV-1']);
        expect(ids('--tag', 'project:dga', '--tag', 'env:dev')).toEqual([]);
        expect(json('board', 'view', 'DEV', '--tag', 'project:gs')[0].total).toBe(1);
        expect(ids()).toHaveLength(3);
    });

    it('draws the board', async () => {
        const { kanban, run, json } = setup();
        await kanban.createTicket('DEV', { title: 'A title that is | far too long', priority: 1 });
        await kanban.createTicket('DEV', { title: 'b', priority: 2 });
        await kanban.createTicket('DEV', { title: 'c', priority: 3 });
        await kanban.createTicket('DEV', { title: 'd', priority: 4, status: 'ready' });
        await kanban.pop(['DEV'], { statuses: ['backlog'] });
        await kanban.pop(['DEV'], { statuses: ['backlog'] });
        await kanban.release('DEV-1');
        await kanban.move('DEV-4', 'in-progress');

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

    it('shows blocked tickets with all their blockers', async () => {
        const { kanban, run, json } = setup();
        for (const priority of [1, 2, 3]) {
            await kanban.createTicket('DEV', { title: 'a', priority });
        }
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

        expect(json('ticket', 'view', 'DEV-1').blockedBy).toMatchObject([
            { ticket: 'DEV-2', reason: 'Needs the API', status: 'backlog', blocking: true },
            { ticket: 'DEV-3', status: 'backlog', blocking: true },
        ]);

        json('ticket', 'unblock', 'DEV-3');
        json('ticket', 'unblock', 'DEV-1', '--from=DEV-2');
        expect(json('board', 'blocked', 'DEV')).toMatchObject([{ id: 'DEV-1', blockedBy: [{ ticket: 'DEV-3' }] }]);
    });

    it('lists boards and statuses, and runs the housekeeping', () => {
        const { json, run } = setup();

        expect(json('board', 'list')).toEqual([
            { id: 'development', prefix: 'DEV', label: 'Development', wip: 0, wipLimit: 3, workflow: null },
        ]);
        expect(json('board', 'statuses', 'DEV')).toHaveLength(6);
        expect(json('board', 'statuses', 'DEV', '--column', 'active')).toMatchObject([
            { id: 'in-progress', column: 'active', start: false, end: false, staleAfterMinutes: 240 },
        ]);
        expect(json('board', 'stale', 'DEV')).toEqual([]);
        expect(json('board', 'archive', '--days=30')).toEqual([]);
        expect(run(['board', 'repair', 'DEV']).code).toBe(1);
    });

    it('archives finished tickets, which stay readable but not writable', async () => {
        const { kanban, json, run } = setup();
        json('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1');
        json('ticket', 'move', 'DEV-1', 'cancelled');

        expect(json('board', 'archive', 'DEV', '--days=1')).toEqual([]);
        // --days is 1 or more, and the ticket only just finished
        expect((await kanban.archive(undefined, 0)).map((ticket) => ticket.id)).toEqual(['DEV-1']);
        expect(json('board', 'archive', '--days=1')).toEqual([]);
        expect(json('ticket', 'view', 'DEV-1')).toMatchObject({ archived: true, edges: {} });
        expect(run(['ticket', 'comment', 'DEV-1', 'x', '--author', 'pm']).err).toContain('is archived');
        expect(json('board', 'view', 'DEV')[3].total).toBe(0);
    });

    it('delays tickets, and reports the activity and health of the board', async () => {
        const { kanban, run, json } = setup();
        await kanban.createTicket('DEV', { title: 'a', priority: 1, status: 'ready' });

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

    it('peeks and pops across several boards', async () => {
        const { kanban, configFile, json } = setup();
        const value = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        value.boards.ops = { ...value.boards.development, id: 'ops', prefix: 'OPS' };
        fs.writeFileSync(configFile, JSON.stringify(value));
        await kanban.createTicket('DEV', { title: 'a', priority: 2 });
        json('ticket', 'new', 'OPS', '--title', 'digest', '--priority', '1');

        expect(json('board', 'peek', 'DEV', 'ops', '-n', '5').map(({ id }: { id: string }) => id)).toEqual(['OPS-1', 'DEV-1']);
        expect(json('board', 'pop', 'DEV', 'OPS', '--max-taken=1')).toMatchObject({ id: 'OPS-1' });
        expect(json('board', 'pop', 'DEV', 'OPS', '--max-taken=1')).toBeNull();
        expect(json('board', 'pop', 'DEV', '--max-taken=1')).toMatchObject({ id: 'DEV-1' });
    });

    it('holds, commits and aborts', async () => {
        const { kanban, run, json } = setup();
        await kanban.createTicket('DEV', { title: 'a', priority: 1, status: 'ready' });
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

    it('uses a different exit code for each kind of failure', async () => {
        const { kanban, configFile, dir, run } = setup();
        await kanban.createTicket('DEV', { title: 'a', priority: 1, status: 'ready' });
        await kanban.block('DEV-1', { reason: 'x' });
        await kanban.createTicket('DEV', { title: 'b', priority: 1, status: 'ready' });

        expect(run(['ticket', 'move', 'DEV-2', 'done'])).toEqual({
            code: 2, out: '', err: 'error: DEV-2: ready -> done is not allowed; allowed: backlog, in-progress, cancelled\n',
        });
        expect(run(['ticket', 'move', 'DEV-1', 'in-progress']).code).toBe(2);
        for (let i = 0; i < 4; i++) {
            await kanban.createTicket('DEV', { title: 'c', priority: 1, status: 'ready' });
        }
        for (const id of ['DEV-3', 'DEV-4', 'DEV-5']) {
            await kanban.move(id, 'in-progress');
        }
        expect(run(['ticket', 'move', 'DEV-6', 'in-progress']).code).toBe(2);
        expect(run(['ticket', 'view', 'DEV-9']).code).toBe(3);
        expect(run(['ticket', 'view', 'OPS-1']).code).toBe(3);
        expect(run(['board', 'view', 'nope']).code).toBe(3);
        expect(run(['ticket', 'move', 'DEV-2', 'in-progress', '--from', 'backlog']).code).toBe(5);
        expect(run(['ticket', 'new', 'DEV', '--title', 'a', '--priority', 'high']).code).toBe(1);

        const big = join(dir, 'big.md');
        fs.writeFileSync(big, 'x'.repeat(64 * 1024 + 1));
        const tooBig = run(['ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--file', big]);
        expect(tooBig.code).toBe(1);
        expect(tooBig.err).toContain('the most is 65536');

        expect(run(['board', 'list'], { cwd: '/' }).code).toBe(4);
        expect(run(['board', 'list'], { cwd: '/', env: { KANBAN_CONFIG: configFile } }).code).toBe(0);
        expect(run(['-c', configFile, 'board', 'list'], { cwd: '/' }).code).toBe(0);
        fs.writeFileSync(configFile, '{}');
        expect(run(['board', 'list']).code).toBe(4);
    });

    it('takes the database from KANBAN_DATABASE, or needs a root', () => {
        const { configFile, dir, run } = setup();
        const other = join(dir, 'other.db');

        expect(run(['ticket', 'new', 'DEV', '--title', 'a', '--priority', '1'], { env: { KANBAN_DATABASE: other } }).code).toBe(0);
        expect(fs.existsSync(other)).toBe(true);
        expect(run(['ticket', 'view', 'DEV-1']).code).toBe(3);

        const { root: _root, ...rest } = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        fs.writeFileSync(configFile, JSON.stringify(rest));
        const missing = run(['board', 'list']);
        expect(missing.code).toBe(4);
        expect(missing.err).toContain('needs "root"');
    });
});
