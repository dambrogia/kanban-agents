import { execFile, execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { classify } from '#src/agent';
import { loadConfig } from '#src/config';
import { holder } from '#src/kanban';
import { paths, readRecord, writeRecord } from '#src/state';
import { tick } from '#src/tick';
import { hooks, notifications, notified, product, type Product } from './support/product.js';

const run = (p: Product) => tick(p.config, { wait: true });

describe('a run that does its job', () => {
    it('is waited for by kanban-dispatch tick --wait, as its own process', async () => {
        const p = await product();
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');

        // not through tick() in this process, which the test runner keeps alive: the command has to stay up by itself
        const bin = fileURLToPath(new URL('../dist/bin/kanban-dispatch.js', import.meta.url));
        const { stdout } = await promisify(execFile)(process.execPath, [bin, '--config', p.config.file, 'tick', '--wait']);

        expect(JSON.parse(stdout)).toEqual({ started: ['DEV-1'], recovered: [] });
        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'in-progress', hold: null });
    });

    it('runs the prompt for the status in a worktree, merges it and cleans up', async () => {
        const p = await product();
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');

        expect(await run(p)).toEqual({ started: ['DEV-1'], recovered: [] });

        const ticket = p.cli('ticket', 'view', 'DEV-1');
        expect(ticket).toMatchObject({ status: 'in-progress', takenAt: null, hold: null, pendingMove: null });
        expect(ticket.log.map(({ type }: { type: string }) => type)).toEqual(['create', 'take', 'hold', 'pending-move', 'commit', 'move']);
        expect(fs.readFileSync(join(p.repo, 'work.txt'), 'utf8')).toBe('done\n');
        expect(p.git('log', '--format=%s', '-1').trim()).toMatch(/^Merge kanban\/DEV-1: ready/);
        expect(p.git('log', '--format=%s', 'HEAD^2', '-1').trim()).toMatch(/^DEV-1: ready/);
        expect(hooks(p)).toEqual(['setup DEV-1 ready', 'after DEV-1 ready 0', 'afterMerge DEV-1 ready']);
        expect(p.git('worktree', 'list').trim().split('\n')).toHaveLength(1);
        expect(p.git('branch', '--list', 'kanban/*').trim()).toBe('');
        expect(readRecord(p.config, 'DEV-1')).toEqual({ ticket: 'DEV-1', attempts: {}, conflicts: [] });
    });

    it('gives the agent a token of its own, which ends with the run', async () => {
        const p = await product();
        const seen = join(p.config.stateDir, 'agent-env.json');
        p.statuses({ ready: { agent: 'builder' } });
        p.prompt('todo', 'ready', `DO: env ${seen}`, 'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        const env = JSON.parse(fs.readFileSync(seen, 'utf8'));
        expect(env).toMatchObject({ KANBAN_URL: p.url, KANBAN_CONFIG: null });
        expect(env.KANBAN_TOKEN).not.toBe(p.dispatcher);

        // the agent's move is logged under its token's name, and the dispatcher's hold under its own
        const log = p.cli('ticket', 'view', 'DEV-1').log;
        const agent = expect.stringMatching(/^builder \(DEV-1 [0-9a-f]{8}\)$/);
        expect(log.find((entry: { type: string }) => entry.type === 'pending-move')).toMatchObject({ author: agent });
        expect(log.find((entry: { type: string }) => entry.type === 'move')).toMatchObject({ author: agent });
        expect(log.find((entry: { type: string }) => entry.type === 'take')).toMatchObject({ author: 'dispatch-test' });

        // revoked when the run committed
        const whoami = spawnSync('kanban', ['whoami'], { encoding: 'utf8', env: { ...process.env, KANBAN_TOKEN: env.KANBAN_TOKEN } });
        expect(whoami.status).toBe(7);
    });

    it("gives setup and after hooks the agent's token, and afterMerge none", async () => {
        const p = await product();
        const tokens = join(p.config.stateDir, 'tokens.log');
        p.hook('setup', `echo "setup $KANBAN_TOKEN" >> ${tokens}`);
        p.hook('after', `echo "after $KANBAN_TOKEN" >> ${tokens}`);
        p.hook('afterMerge', `echo "afterMerge [$KANBAN_TOKEN]" >> ${tokens}`);
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        const [setup, after, afterMerge] = fs.readFileSync(tokens, 'utf8').trim().split('\n');
        const token = setup!.split(' ')[1]!;
        expect(token).toMatch(/^kanban_/);
        expect(token).not.toBe(p.dispatcher);
        expect(after).toBe(`after ${token}`);
        expect(afterMerge).toBe('afterMerge []');
    });

    it("keeps hooks from the dispatcher's own client.json", async () => {
        const p = await product();
        const home = join(p.config.stateDir, 'home');
        const result = join(p.config.stateDir, 'whoami.log');
        fs.mkdirSync(join(home, '.config/kanban'), { recursive: true });
        fs.writeFileSync(join(home, '.config/kanban/client.json'), JSON.stringify({ url: p.url, token: p.dispatcher }));
        p.hook('afterMerge', `HOME=${home} kanban whoami > /dev/null 2>&1; echo "exit $?" >> ${result}`);
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        // an empty KANBAN_TOKEN means no token, not the file's
        expect(fs.readFileSync(result, 'utf8').trim()).toBe('exit 4');
    });

    it('fills in the prompt and keeps a log of the run', async () => {
        const p = await product();
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        const logs = fs.readdirSync(join(p.config.stateDir, 'logs'), { recursive: true }).filter((name) => String(name).endsWith('.json'));
        const log = fs.readFileSync(join(p.config.stateDir, 'logs', String(logs[0])), 'utf8');
        expect(JSON.parse(log).prompt).toContain('Ticket DEV-1 on DEV (development) in ready.');
    });

    it('keeps the ticket held, and its move only recorded, until the work is merged', async () => {
        const p = await product();
        const seen = join(p.config.stateDir, 'seen.json');
        p.hook('after', `kanban ticket view $KANBAN_TICKET > ${seen}`);
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        p.cli('ticket', 'new', 'DEV', '--title', 'b', '--priority', '2', '--status', 'backlog');
        await tick(p.config, { wait: true });

        // what the after hook saw: the agent had moved it, but nothing had happened yet
        expect(JSON.parse(fs.readFileSync(seen, 'utf8'))).toMatchObject({
            status: 'ready', takenAt: expect.any(String), hold: { by: expect.stringMatching(/^dispatch-test:[0-9a-f]{8}$/) }, pendingMove: { to: 'in-progress' },
        });
        expect(p.cli('ticket', 'view', 'DEV-1').status).toBe('in-progress');
    });

    it('runs each status as its agent, with its model or the default one', async () => {
        const p = await product({ model: 'sonnet' });
        p.statuses({ ready: { agent: 'builder', model: 'opus', maxTurns: 30 } });
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        const args = (ticket: string) => {
            const dir = join(p.config.stateDir, 'logs');
            const file = fs.readdirSync(dir, { recursive: true }).map(String).find((name) => name.includes(`${ticket}-`))!;
            return JSON.parse(fs.readFileSync(join(dir, file), 'utf8')).args.join(' ');
        };
        expect(args('DEV-1')).toContain('--max-turns 30 --agent builder --model opus');

        p.statuses({});
        p.cli('ticket', 'new', 'DEV', '--title', 'b', '--priority', '1', '--status', 'ready');
        await run(p);
        expect(args('DEV-2')).toMatch(/--model sonnet$/);
        expect(args('DEV-2')).not.toContain('--agent');
    });

    it('assigns the next status\'s agent, and tells a person when the ticket waits on them', async () => {
        const p = await product();
        p.statuses({ 'in-progress': { agent: 'reviewer' } });
        p.board((config) => { config.workflows.delivery.columns.active.statuses['in-progress'].hitl = 'by-design'; });
        p.cli('ticket', 'new', 'DEV', '--title', 'Fix login', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'in-progress', assignees: ['reviewer'] });
        // from the server, written with the move: once, and not by dispatch as well
        const waiting = (await notifications(p)).filter(({ key }) => key.startsWith('waiting:DEV-1:'));
        expect(waiting).toEqual([expect.objectContaining({ level: 'action', ticket: 'DEV-1', message: expect.stringMatching(/^DEV-1 "Fix login" is waiting on you in /) })]);
        expect((await notified(p)).filter((line) => line.includes('is waiting on you'))).toHaveLength(1);
        expect(hooks(p).filter((line) => line.startsWith('notify'))).toEqual([]);
    });

    it('blocks a ticket whose statuses.json is invalid, like one without a prompt', async () => {
        const p = await product();
        p.statuses({ ready: { agent: 'Not An Agent' } });
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'ready', blocked: true, hold: null });
        const invalid = (await notifications(p)).find(({ level }) => level === 'error');
        expect(invalid).toMatchObject({ ticket: 'DEV-1', message: expect.stringMatching(/^\[dispatch-test\] DEV-1: Invalid .*statuses\.json[\s\S]*ready\.agent/) });
    });

    it('accepts an agent that blocks the ticket instead of moving it', async () => {
        const p = await product();
        p.prompt('todo', 'ready', 'DO: block waiting on the owner');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'ready', blocked: true, takenAt: null, hold: null });
        expect(readRecord(p.config, 'DEV-1').attempts).toEqual({});
        // from the server, written with the agent's block: once, and not by dispatch as well
        const asks = (await notifications(p)).filter(({ message }) => message.includes('is waiting on you'));
        expect(asks).toEqual([expect.objectContaining({
            key: expect.stringMatching(/^asks:DEV-1:/), level: 'action', ticket: 'DEV-1', message: 'DEV-1 "a" is waiting on you: waiting on the owner',
        })]);
    });

    it('accepts an agent that asks to run again later instead of moving', async () => {
        const p = await product();
        p.prompt('todo', 'ready', 'DO: delay 600');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        const ticket = p.cli('ticket', 'view', 'DEV-1');
        expect(ticket).toMatchObject({ status: 'ready', blocked: false, takenAt: null, hold: null });
        expect(Date.parse(ticket.waitUntil) - Date.now()).toBeGreaterThan(590 * 60_000);
        expect(readRecord(p.config, 'DEV-1').attempts).toEqual({});
    });

    it('does not tell a person when the agent blocks on another ticket', async () => {
        const p = await product();
        p.cli('ticket', 'new', 'DEV', '--title', 'deploy', '--priority', '2', '--status', 'backlog');
        p.prompt('todo', 'ready', 'DO: block-by DEV-1 deploy first');
        p.cli('ticket', 'new', 'DEV', '--title', 'b', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(p.cli('ticket', 'view', 'DEV-2')).toMatchObject({ blocked: true, blockedBy: [{ ticket: 'DEV-1' }] });
        expect((await notifications(p)).filter(({ level }) => level === 'action')).toEqual([]);
    });
});

describe('a run that fails', () => {
    it('is released with a delay, and blocked for a person after too many attempts', async () => {
        const p = await product();
        p.prompt('todo', 'ready', 'DO: write work.txt half');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');

        await run(p);
        const first = p.cli('ticket', 'view', 'DEV-1');
        expect(first).toMatchObject({ status: 'ready', takenAt: null, hold: null, blocked: false, waitUntil: expect.any(String) });
        expect(first.log.at(-1)).toMatchObject({ type: 'abort', reason: expect.stringContaining('did not move the ticket') });
        // the partial work is merged, so the next run builds on it
        expect(fs.readFileSync(join(p.repo, 'work.txt'), 'utf8')).toBe('half\n');

        p.cli('ticket', 'edit', 'DEV-1', '--delay-minutes=0');
        await run(p);
        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ blocked: true, takenAt: null });
        expect((await notifications(p)).at(-1)).toMatchObject({
            level: 'error', ticket: 'DEV-1', message: expect.stringMatching(/^\[dispatch-test\] DEV-1 is blocked after 2 failed runs in ready/),
        });
        expect(await run(p)).toMatchObject({ started: [] });
    });

    it('does not merge when the after hook fails, and retries', async () => {
        const p = await product({ hooks: { after: 'exit 3' } });
        p.prompt('todo', 'ready', 'DO: write work.txt done');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(fs.existsSync(join(p.repo, 'work.txt'))).toBe(false);
        expect(p.cli('ticket', 'view', 'DEV-1').log.at(-1).reason).toContain('the after hook failed');
        expect(readRecord(p.config, 'DEV-1').attempts).toEqual({ ready: 1 });
    });

    it('discards the move when the work is not merged', async () => {
        const p = await product({ hooks: { after: 'exit 3' } });
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        const ticket = p.cli('ticket', 'view', 'DEV-1');
        expect(ticket).toMatchObject({ status: 'ready', blocked: false, takenAt: null, hold: null, pendingMove: null });
        expect(ticket.log.at(-1)).toMatchObject({ type: 'abort', discarded: 'in-progress', reason: expect.stringContaining('after hook failed') });
        expect(fs.existsSync(join(p.repo, 'work.txt'))).toBe(false);
    });

    it('keeps the merged work but not the move when the move no longer fits', async () => {
        // the board fills up while the run is going: the after hook starts three other tickets
        const p = await product({ groups: [{ boards: ['DEV'], maxTaken: 1 }], conflicts: { board: 'DEV', status: 'ready' } });
        p.hook('after', `for t in DEV-2 DEV-3 DEV-4; do KANBAN_TOKEN=${p.human} kanban ticket move $t in-progress > /dev/null; done`);
        for (const priority of [1, 2, 2, 2]) {
            p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', String(priority), '--status', 'ready');
        }
        await run(p);

        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'ready', takenAt: null, hold: null });
        expect(p.cli('ticket', 'view', 'DEV-1').log.at(-1).reason).toMatch(/^The move to in-progress no longer fits/);
        expect(fs.readFileSync(join(p.repo, 'work.txt'), 'utf8')).toBe('done\n');
        expect(readRecord(p.config, 'DEV-1').attempts).toEqual({});
    });

    it('stops a run that takes too long', async () => {
        const p = await product({ timeoutMinutes: 0.01 });
        p.prompt('todo', 'ready', 'DO: sleep 30000', 'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        const started = Date.now();
        await run(p);

        expect(Date.now() - started).toBeLessThan(15_000);
        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'ready', takenAt: null, hold: null });
        expect(p.cli('ticket', 'view', 'DEV-1').log.at(-1).reason).toContain('timed out');
    }, 30_000);

    it('sends heartbeats while it runs, so the ticket does not look stale', async () => {
        const p = await product({ heartbeatMinutes: 0.005 });
        p.prompt('todo', 'ready', 'DO: sleep 1500', 'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(p.cli('ticket', 'view', 'DEV-1').log.filter((entry: { type: string }) => entry.type === 'heartbeat'))
            .toContainEqual(expect.objectContaining({ status: 'ready', author: 'dispatch-test' }));
    });

    it('blocks a ticket whose status has no prompt', async () => {
        const p = await product();
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1');
        await run(p);

        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'backlog', blocked: true, takenAt: null, hold: null });
        expect((await notifications(p)).at(-1)).toMatchObject({
            level: 'error', ticket: 'DEV-1', message: `[dispatch-test] DEV-1: No prompt for this status: expected ${join(p.repo, 'workflows/delivery/todo/backlog.md')}`,
        });
    });

    it('looks for the prompts of a board with its own columns under its ID', async () => {
        const p = await product();
        p.board((settings) => {
            const { workflow, ...ops } = settings.boards.ops;
            settings.boards.ops = { ...ops, columns: settings.workflows[workflow].columns };
        });
        fs.mkdirSync(join(p.repo, 'workflows/ops/todo'), { recursive: true });
        fs.copyFileSync(join(p.repo, 'workflows/delivery/todo/ready.md'), join(p.repo, 'workflows/ops/todo/ready.md'));
        p.git('add', '-A');
        p.git('commit', '-qm', 'ops prompts');
        p.cli('ticket', 'new', 'OPS', '--title', 'a', '--priority', '1', '--status', 'ready');

        await run(p);

        expect(p.cli('ticket', 'view', 'OPS-1').status).toBe('in-progress');
    });
});

describe('usage limits and expired logins', () => {
    it('pause the queue without counting an attempt', async () => {
        const p = await product();
        p.prompt('todo', 'ready', 'DO: print {"type":"error","error":{"type":"rate_limit_error"}}', 'DO: exit 1');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'ready', takenAt: null, hold: null, blocked: false, waitUntil: null });
        expect(readRecord(p.config, 'DEV-1').attempts).toEqual({});
        expect((await notifications(p)).at(-1)).toMatchObject({
            level: 'warn', ticket: 'DEV-1', message: expect.stringMatching(/^\[dispatch-test\] Usage limit reached during the run of DEV-1/),
        });
        expect(await run(p)).toEqual({ started: [], recovered: [], skipped: 'backoff' });
    });

    it('are told apart from other failures by the API error in the log', () => {
        expect(classify('{"is_error":true,"api_error":"x","result":"Failed to authenticate"}')).toBe('auth');
        expect(classify('{"error":{"type":"overloaded_error"}}')).toBe('usage');
        expect(classify('tests failed: rate limit config is wrong')).toBe('other');
    });
});

describe('merge conflicts', () => {
    it('become a ticket that blocks the original, with what is needed to resolve them', async () => {
        const p = await product();
        p.prompt('todo', 'ready', 'DO: write shared.txt from the run', 'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '2', '--status', 'ready');
        // someone changes the same file on main while the run is going: the setup hook stands in for that
        const change = join(dirname(p.config.file), 'change.sh');
        fs.writeFileSync(change, `cd ${p.repo} && echo "from main" > shared.txt && git add shared.txt && git commit -qm main`);
        p.hook('setup', `sh ${change}`);

        await run(p);

        const conflict = p.cli('ticket', 'view', 'OPS-1');
        expect(conflict).toMatchObject({ title: 'Merge conflict: kanban/DEV-1 into main', priority: 1, status: 'ready', tags: { kind: 'merge-conflict' }, createdBy: 'dispatch-test' });
        const content = p.content('OPS-1');
        expect(content).toContain(`- Repository: ${p.repo}`);
        expect(content).toContain('- Target branch: main');
        expect(content).toContain('- Branch: kanban/DEV-1');
        expect(content).toContain('- shared.txt');

        const original = p.cli('ticket', 'view', 'DEV-1');
        // the move is discarded, because the work it was based on isn't merged
        expect(original).toMatchObject({ status: 'ready', blocked: true, takenAt: null, hold: null, pendingMove: null });
        expect(original.blockedBy).toMatchObject([{ ticket: 'OPS-1' }]);
        expect(await notifications(p)).toContainEqual(expect.objectContaining({
            level: 'warn', ticket: 'DEV-1', message: '[dispatch-test] DEV-1 could not be merged into main. Filed OPS-1',
        }));

        // the worktree and branch stay for whoever resolves it
        const worktree = readRecord(p.config, 'DEV-1').conflicts[0]!.worktree;
        expect(fs.readFileSync(join(worktree, 'shared.txt'), 'utf8')).toBe('from the run\n');
        expect(fs.readFileSync(join(p.repo, 'shared.txt'), 'utf8')).toBe('from main\n');
        expect(fs.existsSync(join(p.repo, '.git/MERGE_HEAD'))).toBe(false);

        // once the conflict ticket is finished, the next tick cleans up, and DEV-1 runs again on top of main
        p.cli('ticket', 'move', 'OPS-1', 'cancelled');
        p.hook('setup', 'true');
        expect((await run(p)).started).toEqual(['DEV-1']);
        expect(fs.existsSync(worktree)).toBe(false);
        expect(p.git('branch', '--list', 'kanban/*').trim()).toBe('');
        expect(p.cli('ticket', 'view', 'DEV-1').status).toBe('in-progress');
        expect(fs.readFileSync(join(p.repo, 'shared.txt'), 'utf8')).toBe('from the run\n');
    });
});

describe('a remote shared with another dispatcher', () => {
    const pushFromOther = (other: (...args: string[]) => string, otherDir: string, file: string) => {
        fs.writeFileSync(join(otherDir, file), 'other\n');
        other('add', file);
        other('commit', '-qm', `other: ${file}`);
        other('push', '-q', 'origin', 'main');
    };

    it('starts runs from the remote and pushes every merge', async () => {
        const p = await product();
        const { other, otherDir } = p.addRemote();
        pushFromOther(other, otherDir, 'before.txt');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');

        await run(p);

        expect(p.cli('ticket', 'view', 'DEV-1').status).toBe('in-progress');
        other('pull', '-q', 'origin', 'main');
        expect(fs.readFileSync(join(otherDir, 'work.txt'), 'utf8')).toBe('done\n');
        expect(other('log', '--format=%s', '-1').trim()).toMatch(/^Merge kanban\/DEV-1: ready/);
        expect(p.git('rev-parse', 'main')).toBe(p.git('rev-parse', 'origin/main'));
    });

    it('merges again on top, when the other dispatcher pushed first', async () => {
        const p = await product();
        const { other, otherDir } = p.addRemote();
        // the other dispatcher pushes right before this one does, once
        const hook = join(p.repo, '.git/hooks/pre-push');
        fs.writeFileSync(hook, [
            '#!/bin/sh',
            `[ -e ${otherDir}/pushed ] && exit 0`,
            `touch ${otherDir}/pushed`,
            `cd ${otherDir} && unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE`,
            'echo other > meanwhile.txt && git add meanwhile.txt && git commit -qm meanwhile && git push -q origin main',
            '',
        ].join('\n'), { mode: 0o755 });
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');

        await run(p);

        expect(p.cli('ticket', 'view', 'DEV-1').status).toBe('in-progress');
        other('pull', '-q', 'origin', 'main');
        expect(fs.existsSync(join(otherDir, 'work.txt'))).toBe(true);
        expect(fs.existsSync(join(p.repo, 'meanwhile.txt'))).toBe(true);
        expect(p.git('rev-parse', 'main')).toBe(p.git('rev-parse', 'origin/main'));
    });

    it('updates the main checkout from the remote on every tick, so new prompts are used', async () => {
        const p = await product();
        const { other, otherDir } = p.addRemote();
        fs.writeFileSync(join(otherDir, 'workflows/delivery/todo/ready.md'), 'DO: write pushed.txt yes\nDO: move in-progress\n');
        other('commit', '-qam', 'new prompt');
        other('push', '-q', 'origin', 'main');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');

        await run(p);

        expect(fs.readFileSync(join(p.repo, 'pushed.txt'), 'utf8')).toBe('yes\n');
    });

    it('keeps the work on its branch when it can not push', async () => {
        const p = await product();
        const { origin } = p.addRemote();
        fs.writeFileSync(join(p.repo, '.git/hooks/pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        const before = p.git('rev-parse', 'main');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');

        await run(p);

        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'ready', hold: null, pendingMove: null });
        expect((await notified(p)).find((line) => line.startsWith('error'))).toMatch(/could not push main to origin after 3 tries/);
        expect(p.git('rev-parse', 'main')).toBe(before);
        expect(execFileSync('git', ['rev-parse', 'main'], { cwd: origin, encoding: 'utf8' })).toBe(before);
        expect(p.git('branch', '--list', 'kanban/DEV-1').trim()).toBe('kanban/DEV-1');
    });
});

describe('the config', () => {
    it('needs the conflicts board to be one this dispatcher runs', async () => {
        const p = await product();
        const settings = JSON.parse(fs.readFileSync(p.config.file, 'utf8'));
        fs.writeFileSync(p.config.file, JSON.stringify({ ...settings, groups: [{ boards: ['DEV'], maxTaken: 1 }] }));

        expect(() => loadConfig(p.config.file)).toThrow(/conflicts\.board must be one of the boards in groups/);
    });
});

describe('the tick', () => {
    it('starts no more runs than a group allows', async () => {
        const p = await product({ groups: [{ boards: ['DEV'], maxTaken: 1 }, { boards: ['OPS'], maxTaken: 1 }] });
        p.prompt('todo', 'ready', 'DO: sleep 300', 'DO: move in-progress');
        for (const board of ['DEV', 'DEV', 'OPS']) {
            p.cli('ticket', 'new', board, '--title', 'a', '--priority', '1', '--status', 'ready');
        }

        expect((await run(p)).started).toEqual(['DEV-1', 'OPS-1']);
    });

    it('skips a group with boards its token may not take tickets on, says so, and runs the others', async () => {
        const p = await product({ groups: [{ boards: ['DEV'], maxTaken: 1 }, { boards: ['OPS'], maxTaken: 1 }], conflicts: { board: 'DEV', status: 'ready' } });
        process.env.KANBAN_TOKEN = p.cli('token', 'create', 'dispatch-dev', '--role', 'dispatcher', '--boards', 'DEV').token;
        for (const board of ['DEV', 'OPS']) {
            p.cli('ticket', 'new', board, '--title', 'a', '--priority', '1', '--status', 'ready');
        }

        expect((await run(p)).started).toEqual(['DEV-1']);
        expect(p.cli('ticket', 'view', 'OPS-1').takenAt).toBeNull();
        expect(await notified(p)).toContainEqual(expect.stringMatching(/^error \[dispatch-dev\] dispatch-dev may not take tickets on OPS, so the group of OPS is skipped/));
    });

    it('asks the server for its token\'s scope once a tick, however many groups', async () => {
        const p = await product({ groups: [{ boards: ['DEV'], maxTaken: 1 }, { boards: ['OPS'], maxTaken: 1 }], conflicts: { board: 'DEV', status: 'ready' } });
        process.env.KANBAN_TOKEN = p.cli('token', 'create', 'dispatch-dev', '--role', 'dispatcher', '--boards', 'DEV,OPS').token;
        const fetched = vi.spyOn(globalThis, 'fetch');

        await run(p);

        const paths = fetched.mock.calls.map(([url]) => new URL(String(url)).pathname);
        expect(paths.filter((path) => path === '/whoami')).toHaveLength(1);
        expect(paths.filter((path) => path === '/boards')).toHaveLength(1);
        fetched.mockRestore();
    });

    it('recovers a run whose supervisor died', async () => {
        const p = await product();
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        // as this dispatcher's earlier supervisor did, with its token: only the holder may end a hold
        execFileSync('kanban', ['dispatch', 'pop', 'DEV'], { env: process.env });
        execFileSync('kanban', ['dispatch', 'hold', 'DEV-1', '--by', holder('dispatch-test', 'gone')], { env: process.env });
        writeRecord(p.config, {
            ticket: 'DEV-1', attempts: {}, conflicts: [],
            run: { id: 'gone', pid: 999_999, status: 'ready', worktree: paths(p.config).worktree('DEV-1', 'gone'), startedAt: new Date().toISOString() },
        });

        expect(await run(p)).toMatchObject({ recovered: ['DEV-1'], started: ['DEV-1'] });
        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'in-progress' });
        expect((await notified(p))[0]).toMatch(/^warn \[dispatch-test\] DEV-1: The run gone stopped without finishing/);
        expect(p.cli('ticket', 'view', 'DEV-1').log.map(({ type }: { type: string }) => type).slice(0, 4)).toEqual(['create', 'take', 'hold', 'abort']);
    });

    it('does nothing while paused', async () => {
        const p = await product();
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        fs.mkdirSync(p.config.stateDir, { recursive: true });
        fs.writeFileSync(paths(p.config).pause(), '');

        expect(await run(p)).toEqual({ started: [], recovered: [], skipped: 'paused' });
        expect(p.cli('ticket', 'view', 'DEV-1').takenAt).toBeNull();
    });
});
