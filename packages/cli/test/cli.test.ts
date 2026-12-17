import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { KanbanClient } from '@kanban-agents/client';
import { spawnTestServer } from '@kanban-agents/server/testing';

const bin = fileURLToPath(new URL('../dist/bin/console.js', import.meta.url));

/** A fresh copy of the example config, as JSON to change. */
const exampleConfig = () => JSON.parse(fs.readFileSync(new URL('../../core/example.config.json', import.meta.url), 'utf8'));

type Run = { input?: string; token?: string | undefined; env?: Record<string, string | undefined> };

/**
 * A server in its own process with the example config after change(), and the built CLI to call it. The CLI gets
 * only HOME, KANBAN_URL and KANBAN_TOKEN, with a HOME of its own, so a real client.json is never read.
 */
async function setup(change: (config: ReturnType<typeof exampleConfig>) => void = () => {}) {
    const config = exampleConfig();
    change(config);
    const server = await spawnTestServer(config);
    onTestFinished(() => server.close());

    const home = fs.mkdtempSync(join(tmpdir(), 'kanban-cli-'));
    onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));

    const run = (args: string[], options: Run = {}) => {
        const { input = '', env = {} } = options;
        // token: undefined leaves KANBAN_TOKEN out
        const token = 'token' in options ? options.token : server.human;
        const merged = { HOME: home, KANBAN_URL: server.url, KANBAN_TOKEN: token, ...env };
        const result = spawnSync(process.execPath, [bin, ...args], {
            cwd: home,
            encoding: 'utf8',
            input,
            env: Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined)) as NodeJS.ProcessEnv,
        });
        return { code: result.status, out: result.stdout, err: result.stderr };
    };
    const jsonAs = (token: string) => (...args: string[]) => {
        const result = run(args, { token });
        expect(result).toMatchObject({ code: 0, err: '' });
        return JSON.parse(result.out);
    };

    return {
        server,
        home,
        run,
        /** As the owner. */
        json: jsonAs(server.human),
        /** As the dispatcher. */
        dispatcher: jsonAs(server.dispatcher),
        jsonAs,
        /** The owner, through the API, for setting things up. */
        api: new KanbanClient({ url: server.url, token: server.human }),
        /** Makes a ticket look this many days older, as the server can't be given a fake clock. */
        backdate: (id: string, days: number) => {
            const db = new DatabaseSync(join(server.dir, 'kanban.db'));
            const at = new Date(Date.now() - days * 24 * 3_600_000).toISOString();
            db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(at, id);
            db.close();
        },
    };
}

/** Pops a ticket and holds it as the dispatcher, and gets a token for its agent. */
function agentFor(context: Awaited<ReturnType<typeof setup>>, id: string, name = 'builder') {
    context.dispatcher('dispatch', 'hold', id, '--by', 'run-1');
    return context.dispatcher('dispatch', 'agent-token', id, '--name', name, '--minutes', '30');
}

describe('cli', { timeout: 30_000 }, () => {
    it('takes a ticket from new to done', async () => {
        const context = await setup();
        const { run, json, dispatcher } = context;
        const created = run(
            ['ticket', 'new', 'DEV', '--title', 'Fix login', '--priority', '1', '--status', 'ready', '--tag', 'size:light, area:ui', '--file', '-'],
            { input: '# Login\n' }
        );
        expect(JSON.parse(created.out)).toMatchObject({ id: 'DEV-1', status: 'ready', tags: { size: 'light', area: 'ui' }, createdBy: 'human', version: 1 });
        expect(JSON.parse(created.out)).not.toHaveProperty('content');

        expect(json('board', 'peek', 'DEV')).toMatchObject([{ id: 'DEV-1', takenAt: null }]);
        const popped = dispatcher('dispatch', 'pop', 'development');
        expect(popped).toMatchObject({ id: 'DEV-1', blocked: false, column: 'todo', archived: false });
        expect(dispatcher('dispatch', 'pop', 'DEV')).toBeNull();
        expect(dispatcher('dispatch', 'pop', 'DEV', '--max-taken=1')).toBeNull();

        expect(json('ticket', 'status', 'DEV-1')).toMatchObject({
            current: 'ready', visits: 1, blocked: false, blockedBy: [],
            edges: { backlog: 'Spec needs more work', 'in-progress': 'Work is starting', cancelled: 'No longer needed' },
        });
        expect(json('ticket', 'move', 'DEV-1', 'in-progress', '--assign=builder', '--take')).toMatchObject({
            assignees: ['builder'], takenAt: expect.any(String),
        });
        expect(dispatcher('dispatch', 'pop', 'DEV')).toBeNull();
        json('ticket', 'comment', 'DEV-1', 'halfway');
        json('ticket', 'move', 'DEV-1', 'in-review', '--comment', 'ready');
        json('ticket', 'move', 'DEV-1', 'done');

        const view = json('ticket', 'view', 'DEV-1');
        expect(view.log.map((entry: { type: string }) => entry.type)).toEqual(['create', 'take', 'move', 'comment', 'move', 'move']);
        // the author is the token's name
        expect(view.log.map((entry: { author?: string }) => entry.author)).toEqual(['human', 'dispatch-test', 'human', 'human', 'human', 'human']);
        expect(run(['ticket', 'view', 'DEV-1', '--content']).out).toBe('# Login\n');
        expect(run(['ticket', 'comment', 'DEV-1', 'x', '--author', 'pm']).code).toBe(1);
    });

    it('attaches, prints, saves and detaches files', async () => {
        const { home, run, json } = await setup();
        json('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1');
        const file = join(home, 'plan.md');
        fs.writeFileSync(file, '# Plan\n');

        expect(json('ticket', 'attach', 'DEV-1', file)).toMatchObject({ attachment: { name: 'plan.md', bytes: 7, isText: true }, version: 2 });
        expect(json('ticket', 'attach', 'DEV-1', '-', '--name', 'shots/1.png')).toMatchObject({ attachment: { name: 'shots/1.png', bytes: 0 }, version: 3 });
        expect(run(['ticket', 'attach', 'DEV-1', '-']).code).toBe(1);
        expect(run(['ticket', 'attach', 'DEV-1', file, '--name', '../up.md']).code).toBe(1);
        expect(json('ticket', 'view', 'DEV-1').attachments.map((info: { name: string }) => info.name)).toEqual(['plan.md', 'shots/1.png']);

        expect(run(['ticket', 'attachment', 'DEV-1', 'plan.md'])).toEqual({ code: 0, out: '# Plan\n', err: '' });
        const out = join(home, 'out/plan.md');
        expect(run(['ticket', 'attachment', 'DEV-1', 'plan.md', '--out', out]).code).toBe(0);
        expect(fs.readFileSync(out, 'utf8')).toBe('# Plan\n');
        expect(run(['ticket', 'attachment', 'DEV-1', 'shots/1.png']).code).toBe(0);
        expect(run(['ticket', 'attachment', 'DEV-1', 'nope.md']).code).toBe(3);

        expect(json('ticket', 'detach', 'DEV-1', 'plan.md').attachments.map((info: { name: string }) => info.name)).toEqual(['shots/1.png']);
        expect(run(['ticket', 'detach', 'DEV-1', 'plan.md']).code).toBe(3);
    });

    it('edits only what it is given, and clears lists with an empty value', async () => {
        const { api, json, run } = await setup();
        await api.createTicket({ board: 'DEV', title: 'a', priority: 1, tags: { area: 'ui' }, assignees: ['pm'], content: 'body' });

        expect(json('ticket', 'edit', 'DEV-1', '--title', 'b')).toMatchObject({
            title: 'b', priority: 1, tags: { area: 'ui' }, assignees: ['pm'],
        });
        expect(json('ticket', 'edit', 'DEV-1', '--assign=')).toMatchObject({ title: 'b', assignees: [] });
        expect(await api.content('DEV-1')).toBe('body');
        expect(run(['ticket', 'edit', 'DEV-1', '--tags=x']).code).toBe(1);
        expect(run(['ticket', 'edit', 'DEV-1', '--keywords=x']).code).toBe(1);
    });

    it('adds and removes tags one at a time', async () => {
        const { run, json } = await setup();
        json('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--tag', 'project:web-app', '--tag=env:prod');

        expect(json('ticket', 'tag', 'add', 'DEV-1', '--tag', 'needs', '--value', 'human').tags)
            .toEqual({ project: 'web-app', env: 'prod', needs: 'human' });

        const again = run(['ticket', 'tag', 'add', 'DEV-1', '--tag', 'project', '--value', 'web-api']);
        expect(again.code).toBe(5);
        expect(again.err).toContain('already has the tag project:web-app');
        expect(json('ticket', 'tag', 'add', 'DEV-1', '--tag', 'project', '--value', 'web-api', '--overwrite').tags.project).toBe('web-api');

        expect(json('ticket', 'tag', 'remove', 'DEV-1', '--tag', 'env').tags).toEqual({ project: 'web-api', needs: 'human' });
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
        const { api, run, json, backdate } = await setup();
        await api.createTicket({ board: 'DEV', title: 'Login fails', priority: 1, content: 'Times out on single sign on.' });
        await api.createTicket({ board: 'DEV', title: 'Billing', priority: 1, content: 'No login after the billing change.' });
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

        backdate('DEV-3', 2);
        expect(json('board', 'archive', '--days=1')).toMatchObject([{ id: 'DEV-3' }]);
        expect(ids('old')).toEqual(['DEV-3']);
        expect(ids('old', '--no-archived')).toEqual([]);

        expect(run(['search']).code).toBe(1);
        expect(run(['search', '-billing']).code).toBe(1);
        expect(run(['search', '--', '-billing']).err).toContain('at least one word');
        expect(run(['search', 'login', '--board=nope']).code).toBe(3);
    });

    it('shows only the tickets with all of the given tags', async () => {
        const { api, json } = await setup();
        await api.createTicket({ board: 'DEV', title: 'a', priority: 1, tags: { project: 'web-app', env: 'prod' } });
        await api.createTicket({ board: 'DEV', title: 'b', priority: 1, tags: { project: 'web-app' } });
        await api.createTicket({ board: 'DEV', title: 'c', priority: 1, tags: { project: 'web-api' } });

        const ids = (...tags: string[]) => json('board', 'view', 'DEV', ...tags)
            .flatMap((column: { tickets: { id: string }[] }) => column.tickets.map((ticket) => ticket.id));

        expect(ids('--tag', 'project:web-app')).toEqual(['DEV-1', 'DEV-2']);
        expect(ids('--tag', 'project:web-app,env:prod')).toEqual(['DEV-1']);
        expect(ids('--tag', 'project:web-app', '--tag', 'env:dev')).toEqual([]);
        expect(json('board', 'view', 'DEV', '--tag', 'project:web-api')[0].total).toBe(1);
        expect(ids()).toHaveLength(3);
    });

    it('draws the board', async () => {
        const { api, run, json, dispatcher } = await setup();
        await api.createTicket({ board: 'DEV', title: 'A title that is | far too long', priority: 1 });
        await api.createTicket({ board: 'DEV', title: 'b', priority: 2 });
        await api.createTicket({ board: 'DEV', title: 'c', priority: 3 });
        await api.createTicket({ board: 'DEV', title: 'd', priority: 4, status: 'ready' });
        dispatcher('dispatch', 'pop', 'DEV', '--status', 'backlog');
        dispatcher('dispatch', 'pop', 'DEV', '--status', 'backlog');
        dispatcher('dispatch', 'release', 'DEV-1');
        json('ticket', 'move', 'DEV-4', 'in-progress');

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
        expect(json('board', 'view', 'DEV', '--rows', '2')[0]).toEqual({
            id: 'todo', label: 'To Do', total: 3, tickets: [expect.objectContaining({ id: 'DEV-1' }), expect.objectContaining({ id: 'DEV-2' })],
        });
    });

    it('shows blocked tickets with all their blockers', async () => {
        const { api, run, json } = await setup();
        for (const priority of [1, 2, 3]) {
            await api.createTicket({ board: 'DEV', title: 'a', priority });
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

    it('lists boards and statuses, and runs the housekeeping', async () => {
        const { json, run } = await setup();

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
        expect(run(['board', 'pop', 'DEV']).code).toBe(1);
    });

    it('archives finished tickets, which stay readable but not writable', async () => {
        const { json, run, backdate } = await setup();
        json('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1');
        json('ticket', 'move', 'DEV-1', 'cancelled');

        expect(json('board', 'archive', 'DEV', '--days=1')).toEqual([]);
        backdate('DEV-1', 2);
        expect(json('board', 'archive', 'DEV', '--days=1')).toMatchObject([{ id: 'DEV-1', archivedAt: expect.any(String) }]);
        expect(json('board', 'archive', '--days=1')).toEqual([]);
        expect(json('ticket', 'view', 'DEV-1')).toMatchObject({ archived: true, edges: {} });
        const comment = run(['ticket', 'comment', 'DEV-1', 'x']);
        expect(comment.code).toBe(1);
        expect(comment.err).toContain('is archived');
        expect(json('board', 'view', 'DEV')[3].total).toBe(0);
    });

    it('delays tickets, and reports the activity and health of the board', async () => {
        const { api, run, json, dispatcher } = await setup();
        await api.createTicket({ board: 'DEV', title: 'a', priority: 1, status: 'ready' });

        expect(json('ticket', 'move', 'DEV-1', 'in-progress', '--delay-minutes=15')).toMatchObject({
            waitUntil: expect.any(String), looping: false,
        });
        expect(json('board', 'peek', 'DEV')).toEqual([]);
        expect(json('board', 'health', 'DEV', '--minutes=30')).toMatchObject({ healthy: true, moved: 1, delayed: 1 });
        expect(run(['board', 'view', 'DEV', '--table']).out).toContain('DEV-1 a (in-progress, delayed)');

        json('ticket', 'edit', 'DEV-1', '--delay-minutes=0');
        dispatcher('dispatch', 'pop', 'DEV');
        expect(json('board', 'activity', 'DEV', '-n', '1', '--minutes=5')).toMatchObject([{ ticket: 'DEV-1', type: 'take', pulled: true }]);

        dispatcher('dispatch', 'release', 'DEV-1');
        json('ticket', 'block', 'DEV-1', '--reason=x');
        const unhealthy = run(['board', 'health', 'DEV']);
        expect(unhealthy.code).toBe(6);
        expect(JSON.parse(unhealthy.out)).toMatchObject({ healthy: false, problems: [expect.stringContaining('stuck')] });

        dispatcher('dispatch', 'delay', 'DEV-1', '10');
        expect(json('ticket', 'view', 'DEV-1').waitUntil).toEqual(expect.any(String));
    });

    it('applies a config, and runs boards from a shared workflow', async () => {
        const { home, json, run } = await setup();
        json('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');

        const value = exampleConfig();
        const { columns, wipLimit, ...development } = value.boards.development;
        value.workflows = { delivery: { wipLimit, columns } };
        value.boards = { development: { ...development, workflow: 'delivery' }, shop: { label: 'Shop', prefix: 'SHOP', workflow: 'delivery' } };
        const other = { ...value.boards.development, prefix: 'OTH' };
        const file = join(home, 'kanban.config.json');
        fs.writeFileSync(file, JSON.stringify(value));

        expect(json('config', 'apply', file)).toMatchObject({ version: 2, appliedBy: 'human' });
        expect(json('config', 'show')).toMatchObject({ version: 2, config: { workflows: { delivery: { wipLimit: 3 } } } });
        expect(json('board', 'list')).toMatchObject([
            { id: 'development', workflow: 'delivery', wipLimit: 3 },
            { id: 'shop', prefix: 'SHOP', workflow: 'delivery', wipLimit: 3 },
        ]);
        json('ticket', 'new', 'SHOP', '--title', 'a', '--priority', '1', '--status', 'ready');
        expect(json('ticket', 'move', 'SHOP-1', 'in-progress')).toMatchObject({ status: 'in-progress', column: 'active' });

        // dropping a board that has a ticket is refused, and so is a config that isn't valid
        fs.writeFileSync(file, JSON.stringify({ ...value, boards: { shop: value.boards.shop, other } }));
        const dropped = run(['config', 'apply', file]);
        expect(dropped.code).toBe(4);
        expect(dropped.err).toContain('DEV-1');
        fs.writeFileSync(file, '{}');
        expect(run(['config', 'apply', file]).code).toBe(4);
        // a file that isn't JSON, or isn't there, is a config error too
        fs.writeFileSync(file, '{ not json');
        expect(run(['config', 'apply', file])).toMatchObject({ code: 4, err: expect.stringContaining(file) });
        expect(run(['config', 'apply', `${file}.missing`]).code).toBe(4);
        expect(json('config', 'show').version).toBe(2);
    });

    it('peeks and pops across several boards', async () => {
        const { api, json, dispatcher } = await setup((value) => {
            value.boards.ops = { ...value.boards.development, id: 'ops', prefix: 'OPS' };
        });
        await api.createTicket({ board: 'DEV', title: 'a', priority: 2 });
        json('ticket', 'new', 'OPS', '--title', 'digest', '--priority', '1');

        expect(json('board', 'peek', 'DEV', 'ops', '-n', '5').map(({ id }: { id: string }) => id)).toEqual(['OPS-1', 'DEV-1']);
        expect(dispatcher('dispatch', 'pop', 'DEV', 'OPS', '--max-taken=1')).toMatchObject({ id: 'OPS-1' });
        expect(dispatcher('dispatch', 'pop', 'DEV', 'OPS', '--max-taken=1')).toBeNull();
        expect(dispatcher('dispatch', 'pop', 'DEV', '--max-taken=1')).toMatchObject({ id: 'DEV-1' });
    });

    it('holds, commits and aborts as the dispatcher', async () => {
        const { api, run, json, dispatcher, server } = await setup();
        await api.createTicket({ board: 'DEV', title: 'a', priority: 1, status: 'ready' });
        dispatcher('dispatch', 'pop', 'DEV');
        dispatcher('dispatch', 'hold', 'DEV-1', '--by', 'run-1');

        expect(json('ticket', 'move', 'DEV-1', 'in-progress')).toMatchObject({ status: 'ready', pendingMove: { to: 'in-progress' } });
        expect(json('ticket', 'status', 'DEV-1')).toMatchObject({ current: 'ready', hold: { by: 'run-1' }, pendingMove: { to: 'in-progress' } });
        dispatcher('dispatch', 'heartbeat', 'DEV-1');
        expect(dispatcher('dispatch', 'commit', 'DEV-1')).toMatchObject({ status: 'in-progress', hold: null });

        dispatcher('dispatch', 'pop', 'DEV');
        dispatcher('dispatch', 'hold', 'DEV-1', '--by', 'run-2');
        const as = (...args: string[]) => run(args, { token: server.dispatcher }).code;
        expect(as('dispatch', 'hold', 'DEV-1', '--by', 'run-3')).toBe(5);
        expect(as('dispatch', 'release', 'DEV-1')).toBe(5);
        expect(dispatcher('dispatch', 'abort', 'DEV-1', '--reason', 'tests failed')).toMatchObject({ status: 'in-progress', takenAt: null, hold: null });
        expect(as('dispatch', 'commit', 'DEV-1')).toBe(5);
        expect(dispatcher('dispatch', 'assign', 'DEV-1', 'reviewer,qa').assignees).toEqual(['reviewer', 'qa']);
        expect(dispatcher('dispatch', 'block', 'DEV-1', '--reason', 'Owner: the key').blocked).toBe(true);
    });

    it('lists and shows runs', async () => {
        const { api, run, json, dispatcher, server } = await setup();
        await api.createTicket({ board: 'DEV', title: 'a', priority: 1, status: 'ready' });
        dispatcher('dispatch', 'pop', 'DEV');
        dispatcher('dispatch', 'hold', 'DEV-1', '--by', 'run-1');

        const open = json('runs', 'list', '--open');
        expect(open).toMatchObject([{ ticket: 'DEV-1', outcome: null, endedAt: null }]);
        expect(json('runs', 'view', open[0].id)).toMatchObject({ id: open[0].id, models: [] });

        // without --outcome, the abort is recorded as aborted
        dispatcher('dispatch', 'abort', 'DEV-1', '--reason', 'stopped');
        expect(json('runs', 'list', '--ticket', 'DEV-1', '--outcome', 'aborted', '--limit', '5')).toMatchObject([{ id: open[0].id, outcome: 'aborted' }]);
        expect(json('runs', 'list', '--open')).toEqual([]);
        expect(json('runs', 'list', '--after', open[0].id)).toEqual([]);

        expect(run(['runs', 'view', '00000000-0000-4000-8000-000000000000']).code).toBe(3);
        expect(run(['runs', 'list', '--outcome', 'exploded']).code).toBe(1);
        expect(run(['runs', 'list'], { token: server.dispatcher }).code).toBe(7);
    });

    it('lets each role do only its own work', async () => {
        const context = await setup();
        const { api, run, server } = context;
        await api.createTicket({ board: 'DEV', title: 'a', priority: 1, status: 'ready' });
        await api.createTicket({ board: 'DEV', title: 'b', priority: 2, status: 'ready' });
        context.dispatcher('dispatch', 'pop', 'DEV');
        const agent = agentFor(context, 'DEV-1');
        expect(agent).toMatchObject({ name: expect.stringMatching(/^builder \(DEV-1 [0-9a-f]{8}\)$/), token: expect.any(String) });

        expect(context.json('whoami')).toEqual({ name: 'human', role: 'human', scope: null, boards: null });
        expect(context.dispatcher('whoami')).toEqual({ name: 'dispatch-test', role: 'dispatcher', scope: null, boards: null });
        expect(context.jsonAs(agent.token)('whoami')).toEqual({ name: agent.name, role: 'agent', scope: { ticket: 'DEV-1', agent: 'builder', run: expect.any(String), holdAt: expect.any(String) }, boards: null });

        // the dispatcher doesn't move tickets, the agent only its own
        const dispatcherMove = run(['ticket', 'move', 'DEV-2', 'in-progress'], { token: server.dispatcher });
        expect(dispatcherMove.code).toBe(7);
        expect(dispatcherMove.err).toContain('dispatcher');
        expect(context.jsonAs(agent.token)('ticket', 'move', 'DEV-1', 'in-progress')).toMatchObject({ pendingMove: { to: 'in-progress' } });
        expect(run(['ticket', 'move', 'DEV-2', 'in-progress'], { token: agent.token }).code).toBe(7);
        expect(run(['dispatch', 'pop', 'DEV'], { token: agent.token }).code).toBe(7);
        expect(run(['token', 'list'], { token: server.dispatcher }).code).toBe(7);

        // commit ends the run, and the agent's token with it
        context.dispatcher('dispatch', 'commit', 'DEV-1');
        expect(context.json('ticket', 'view', 'DEV-1').status).toBe('in-progress');
        expect(run(['whoami'], { token: agent.token }).code).toBe(7);
    });

    it('creates, lists and revokes tokens', async () => {
        const { json, run } = await setup();
        const created = json('token', 'create', 'dispatch-ops', '--role', 'dispatcher', '--days', '30');
        expect(created).toMatchObject({ name: 'dispatch-ops', role: 'dispatcher', token: expect.stringMatching(/^kanban_/), expiresAt: expect.any(String) });

        expect(run(['whoami'], { token: created.token }).code).toBe(0);
        const listed = json('token', 'list');
        expect(listed.map((token: { name: string }) => token.name)).toEqual(expect.arrayContaining(['human', 'dispatch-test', 'dispatch-ops']));
        expect(JSON.stringify(listed)).not.toContain(created.token);

        expect(json('token', 'revoke', created.id)).toEqual({ revoked: true });
        const revoked = run(['whoami'], { token: created.token });
        expect(revoked.code).toBe(7);
        expect(revoked.err).toContain('revoked');
        expect(run(['token', 'revoke', created.id]).code).toBe(3);
        expect(run(['token', 'create', 'x', '--role', 'agent']).code).toBe(1);
    });

    it('creates a dispatcher token limited to boards, which pops only from them', async () => {
        const { json, run } = await setup();
        const created = json('token', 'create', 'dispatch-dev', '--role', 'dispatcher', '--boards', 'DEV');
        expect(created).toMatchObject({ role: 'dispatcher', boards: ['development'] });
        expect(JSON.parse(run(['whoami'], { token: created.token }).out).boards).toEqual(['development']);

        expect(run(['token', 'create', 'x', '--role', 'dispatcher', '--boards', 'NOPE']).code).toBe(1);
        expect(run(['token', 'create', 'x', '--role', 'human', '--boards', 'DEV']).code).toBe(1);
    });

    it('takes the server from client.json when the environment does not name it', async () => {
        const { home, run, server } = await setup();
        const missing = run(['board', 'list'], { token: undefined, env: { KANBAN_URL: undefined } });
        expect(missing.code).toBe(4);
        expect(missing.err).toContain('KANBAN_URL and KANBAN_TOKEN');

        fs.mkdirSync(join(home, '.config/kanban'), { recursive: true });
        fs.writeFileSync(join(home, '.config/kanban/client.json'), JSON.stringify({ url: server.url, token: server.dispatcher }));
        const fromFile = run(['whoami'], { token: undefined, env: { KANBAN_URL: undefined } });
        expect(JSON.parse(fromFile.out)).toMatchObject({ name: 'dispatch-test' });
        // a variable wins over the file
        expect(JSON.parse(run(['whoami'], { env: { KANBAN_URL: undefined } }).out)).toMatchObject({ name: 'human' });
    });

    it('uses a different exit code for each kind of failure', async () => {
        const { api, home, run, json } = await setup();
        await api.createTicket({ board: 'DEV', title: 'a', priority: 1, status: 'ready' });
        await api.block('DEV-1', { reason: 'x' });
        await api.createTicket({ board: 'DEV', title: 'b', priority: 1, status: 'ready' });

        expect(run(['ticket', 'move', 'DEV-2', 'done'])).toEqual({
            code: 2, out: '', err: 'error: DEV-2: ready -> done is not allowed; allowed: backlog, in-progress, cancelled\n',
        });
        expect(run(['ticket', 'move', 'DEV-1', 'in-progress']).code).toBe(2);
        for (let i = 0; i < 4; i++) {
            await api.createTicket({ board: 'DEV', title: 'c', priority: 1, status: 'ready' });
        }
        for (const id of ['DEV-3', 'DEV-4', 'DEV-5']) {
            json('ticket', 'move', id, 'in-progress');
        }
        expect(run(['ticket', 'move', 'DEV-6', 'in-progress']).code).toBe(2);
        expect(run(['ticket', 'view', 'DEV-9']).code).toBe(3);
        expect(run(['ticket', 'view', 'OPS-1']).code).toBe(3);
        expect(run(['board', 'view', 'nope']).code).toBe(3);
        expect(run(['ticket', 'move', 'DEV-2', 'in-progress', '--from', 'backlog']).code).toBe(5);
        expect(run(['ticket', 'new', 'DEV', '--title', 'a', '--priority', 'high']).code).toBe(1);

        const big = join(home, 'big.md');
        fs.writeFileSync(big, 'x'.repeat(64 * 1024 + 1));
        const tooBig = run(['ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--file', big]);
        expect(tooBig.code).toBe(8);
        expect(tooBig.err).toContain('the most is 65536');

        expect(run(['board', 'list'], { token: 'kanban_nope' }).code).toBe(7);
        const unreachable = run(['board', 'list'], { env: { KANBAN_URL: 'http://127.0.0.1:1' } });
        expect(unreachable.code).toBe(1);
        expect(unreachable.err).toContain('Could not reach the kanban server');
    });
});
