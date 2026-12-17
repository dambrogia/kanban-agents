import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { holder } from '#src/kanban';
import { paths, readRecord, writeRecord } from '#src/state';
import { tick } from '#src/tick';
import { product, type Product } from './support/product.js';

const run = (p: Product) => tick(p.config, { wait: true });
const runs = (p: Product, ...filter: string[]) => p.cli('runs', 'list', ...filter);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A result line like Claude Code's, which the fake agent ends with. */
const result = JSON.stringify({
    type: 'result', subtype: 'success', duration_api_ms: 700, num_turns: 4, session_id: 'sess-1', total_cost_usd: 0.25,
    usage: { input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 33, cache_creation_input_tokens: 44 },
    modelUsage: { 'mock-large': { inputTokens: 11, outputTokens: 22, cacheReadInputTokens: 33, cacheCreationInputTokens: 44, costUSD: 0.25 } },
});
const usage = { agentMs: expect.any(Number), apiMs: 700, turns: 4, sessionId: 'sess-1', costUsd: 0.25, inputTokens: 11, outputTokens: 22, cacheReadTokens: 33, cacheWriteTokens: 44 };

/** DEV-1 with an agent that ends with a result, and one more line of what it does. */
async function started(lines: string[], settings: Record<string, unknown> = {}) {
    const p = await product(settings);
    p.statuses({ ready: { agent: 'builder', model: 'opus' } });
    p.prompt('todo', 'ready', ...lines, `DO: result ${result}`);
    p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
    return p;
}

describe('the runs a dispatcher records', () => {
    it('sends the run, its agent, model and attempt on the hold, and its usage on the commit', async () => {
        const p = await started(['DO: move in-progress']);
        p.hook('after', `kanban ticket view $KANBAN_TICKET > ${join(p.config.stateDir, 'seen.json')}`);
        await run(p);
        const seen = JSON.parse(fs.readFileSync(join(p.config.stateDir, 'seen.json'), 'utf8'));

        const [found] = runs(p);
        expect(found).toMatchObject({
            ticket: 'DEV-1', startStatus: 'ready', dispatcher: 'dispatch-test', agent: 'builder', model: 'opus', attempt: 1,
            outcome: 'moved', endStatus: 'in-progress', ...usage,
        });
        expect(found.id).toMatch(UUID);
        // everything local keeps the first 8 characters
        expect(found.holder).toBe(holder('dispatch-test', found.id.slice(0, 8)));
        expect(seen).toMatchObject({ hold: { run: found.id, by: found.holder } });
        expect(p.cli('runs', 'view', found.id).models).toEqual([{ model: 'mock-large', input: 11, output: 22, cacheRead: 33, cacheWrite: 44, costUsd: 0.25 }]);
        expect(runs(p, '--open')).toEqual([]);
    });

    it('takes the model from the config when the status sets none, and counts the failed attempts', async () => {
        const p = await product({ model: 'sonnet' });
        p.prompt('todo', 'ready', 'DO: write work.txt half');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);
        p.cli('ticket', 'edit', 'DEV-1', '--delay-minutes=0');
        await run(p);

        expect(runs(p).map(({ model, agent, attempt, outcome }: any) => ({ model, agent, attempt, outcome }))).toEqual([
            { model: 'sonnet', agent: null, attempt: 1, outcome: 'failed' },
            { model: 'sonnet', agent: null, attempt: 2, outcome: 'failed' },
        ]);
        // the fake agent's default result has no usage but the time
        expect(runs(p)[0]).toMatchObject({ agentMs: expect.any(Number), apiMs: null, turns: null, inputTokens: null, costUsd: null });
    });

    it('records no agent or model when statuses.json is invalid, and no usage when no agent ran', async () => {
        const p = await product();
        p.statuses({ ready: { agent: 'Not Valid' } });
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(runs(p)).toMatchObject([{ agent: null, model: null, attempt: 1, outcome: 'no-prompt', agentMs: null, costUsd: null }]);
    });

    it('records a run without a prompt as no-prompt', async () => {
        const p = await product();
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1');
        await run(p);

        expect(runs(p)).toMatchObject([{ ticket: 'DEV-1', outcome: 'no-prompt', agentMs: null }]);
    });

    it('records a run that failed, with the usage it had', async () => {
        const p = await started(['DO: write work.txt half']);
        await run(p);

        expect(runs(p)).toMatchObject([{ outcome: 'failed', endStatus: 'ready', ...usage }]);
    });

    it('records a run that failed because the after hook did', async () => {
        const p = await started(['DO: move in-progress'], { hooks: { after: 'exit 3' } });
        await run(p);

        expect(runs(p)).toMatchObject([{ outcome: 'failed', ...usage }]);
    });

    it('records a run that timed out, with only the time', async () => {
        const p = await product({ timeoutMinutes: 0.01 });
        p.prompt('todo', 'ready', 'DO: sleep 30000', 'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        const [found] = runs(p);
        expect(found).toMatchObject({ outcome: 'timed-out', apiMs: null, turns: null, inputTokens: null, costUsd: null });
        expect(found.agentMs).toBeGreaterThan(300);
        expect(p.cli('runs', 'view', found.id).models).toEqual([]);
    }, 30_000);

    it('records a run that paused the queue', async () => {
        const p = await product();
        p.prompt('todo', 'ready', 'DO: print {"type":"error","error":{"type":"rate_limit_error"}}', 'DO: exit 1');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(runs(p)).toMatchObject([{ outcome: 'paused', agentMs: expect.any(Number) }]);
    });

    it('records a run that blocked the ticket', async () => {
        const p = await started(['DO: block waiting on the owner']);
        await run(p);

        expect(runs(p)).toMatchObject([{ outcome: 'blocked', ...usage }]);
    });

    it('records a run that asked to run again later as retry', async () => {
        const p = await started(['DO: delay 600']);
        await run(p);

        expect(runs(p)).toMatchObject([{ outcome: 'retry', ...usage }]);
    });

    it('records a run whose merge conflicted', async () => {
        const p = await started(['DO: write shared.txt from the run', 'DO: move in-progress']);
        const change = join(dirname(p.config.file), 'change.sh');
        fs.writeFileSync(change, `cd ${p.repo} && echo "from main" > shared.txt && git add shared.txt && git commit -qm main`);
        p.hook('setup', `sh ${change}`);
        await run(p);

        expect(runs(p)).toMatchObject([{ ticket: 'DEV-1', outcome: 'conflict', ...usage }]);
    });

    it('records a run whose move no longer fits', async () => {
        const p = await product({ groups: [{ boards: ['DEV'], maxTaken: 1 }], conflicts: { board: 'DEV', status: 'ready' } });
        p.prompt('todo', 'ready', 'DO: write work.txt done', 'DO: move in-progress', `DO: result ${result}`);
        p.hook('after', `for t in DEV-2 DEV-3 DEV-4; do KANBAN_TOKEN=${p.human} kanban ticket move $t in-progress > /dev/null; done`);
        for (const priority of [1, 2, 2, 2]) {
            p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', String(priority), '--status', 'ready');
        }
        await run(p);

        expect(runs(p, '--ticket', 'DEV-1')).toMatchObject([{ outcome: 'no-fit', ...usage }]);
    });
});

describe('recovery of a run', () => {
    /** DEV-1 popped and held with the current token by a run whose supervisor is gone. */
    function dead(p: Product, extra: { unreachable?: boolean; held?: boolean }) {
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        p.prompt('todo', 'ready', 'DO: write work.txt half');
        // as this dispatcher's earlier supervisor did, with its token
        const dispatch = (...args: string[]) => execFileSync('kanban', args, { env: process.env, encoding: 'utf8' });
        dispatch('dispatch', 'pop', 'DEV');
        const id = 'a1b2c3d4';
        dispatch('dispatch', 'hold', 'DEV-1', '--by', holder('dispatch-test', id));
        writeRecord(p.config, {
            ticket: 'DEV-1', attempts: {}, conflicts: [],
            run: { id, pid: 999_999, status: 'ready', worktree: paths(p.config).worktree('DEV-1', id), startedAt: new Date().toISOString(), ...extra },
        });
    }

    it.each([
        ['lost', {}],
        ['unreachable', { unreachable: true }],
    ])('ends the run as %s, without usage', async (outcome, extra) => {
        const p = await product({ groups: [{ boards: ['OPS'], maxTaken: 1 }] });
        dead(p, extra);
        // only recovery runs: the group's board has no tickets
        await run(p);

        expect(runs(p, '--ticket', 'DEV-1')).toMatchObject([{ outcome, endStatus: 'ready', agentMs: null, costUsd: null}]);
        expect(readRecord(p.config, 'DEV-1').run).toBeUndefined();
    });
});
