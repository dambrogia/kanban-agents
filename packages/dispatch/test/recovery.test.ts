import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { holder } from '#src/kanban';
import { paths, readRecord, writeRecord } from '#src/state';
import { tick } from '#src/tick';
import { notified, product, type Product } from './support/product.js';

const run = (p: Product) => tick(p.config, { wait: true });
const asDispatcher = (...args: string[]) => execFileSync('kanban', args, { env: process.env, encoding: 'utf8' });

/** A run of this dispatcher's that died: DEV-1 popped and held with the current token, and its record left behind. */
function deadRun(p: Product, held: boolean) {
    p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
    asDispatcher('dispatch', 'pop', 'DEV');

    if (held) {
        asDispatcher('dispatch', 'hold', 'DEV-1', '--by', holder('dispatch-test', 'gone'));
    }

    writeRecord(p.config, {
        ticket: 'DEV-1', attempts: {}, conflicts: [],
        run: { id: 'gone', pid: 999_999, status: 'ready', worktree: paths(p.config).worktree('DEV-1', 'gone'), startedAt: new Date().toISOString(), held },
    });
}

/** A group per board, so a token for OPS alone still runs one of them. */
const split = { groups: [{ boards: ['DEV'], maxTaken: 1 }, { boards: ['OPS'], maxTaken: 1 }] };

describe('recovery', () => {
    it.each([
        ['the same name', 'dispatch-test'],
        ['another name', 'dispatch-new'],
    ])('tells the owner about a hold of an earlier token with %s, and keeps dispatching', async (_, name) => {
        const p = await product();
        deadRun(p, true);
        p.cli('ticket', 'new', 'DEV', '--title', 'b', '--priority', '2', '--status', 'ready');

        // the dispatcher's token is rotated while DEV-1 is still held by the old one
        process.env.KANBAN_TOKEN = p.cli('token', 'create', name, '--role', 'dispatcher').token;

        const result = await run(p);
        expect(result).toMatchObject({ recovered: ['DEV-1'], started: ['DEV-2'] });
        expect(result.skipped).toBeUndefined();
        // the sender is the token that sent it: the new one
        expect(await notified(p)).toContainEqual(expect.stringMatching(new RegExp(`^action \\[${name}\\] DEV-1: The run gone stopped without finishing, but it is held by an earlier token .*only the owner can abort`)));
        // not the ticket's fault: no attempt counted, and the hold stays for the owner
        expect(readRecord(p.config, 'DEV-1')).toEqual({ ticket: 'DEV-1', attempts: {}, conflicts: [] });
        expect(p.cli('ticket', 'view', 'DEV-1').hold).toMatchObject({ by: holder('dispatch-test', 'gone') });
    });

    it('tells the owner about a held run on a board its token no longer covers, and keeps dispatching the others', async () => {
        const p = await product(split);
        deadRun(p, true);
        p.cli('ticket', 'new', 'OPS', '--title', 'b', '--priority', '1', '--status', 'ready');

        // the owner narrowed this dispatcher to OPS while DEV-1 was held
        process.env.KANBAN_TOKEN = p.cli('token', 'create', 'dispatch-test', '--role', 'dispatcher', '--boards', 'OPS').token;

        const result = await run(p);
        expect(result).toMatchObject({ recovered: ['DEV-1'], started: ['OPS-1'] });
        expect(result.skipped).toBeUndefined();
        expect(await notified(p)).toContainEqual(expect.stringMatching(
            /^error \[dispatch-test\] DEV-1: The run gone stopped without finishing, but this dispatcher's token no longer covers its board, development, which only the owner can abort now: kanban dispatch abort DEV-1/,
        ));
        expect(readRecord(p.config, 'DEV-1')).toEqual({ ticket: 'DEV-1', attempts: {}, conflicts: [] });
        expect(p.cli('ticket', 'view', 'DEV-1').hold).toMatchObject({ by: holder('dispatch-test', 'gone') });
    });

    it('tells the owner about a ticket popped but never held on a board its token no longer covers', async () => {
        const p = await product(split);
        deadRun(p, false);
        process.env.KANBAN_TOKEN = p.cli('token', 'create', 'dispatch-test', '--role', 'dispatcher', '--boards', 'OPS').token;

        expect(await run(p)).toMatchObject({ recovered: ['DEV-1'] });
        expect(await notified(p)).toContainEqual(expect.stringMatching(/^error \[dispatch-test\] DEV-1: The run gone never started, but this dispatcher's token no longer covers its board, development/));
        expect(p.cli('ticket', 'view', 'DEV-1').takenAt).not.toBeNull();
    });

    it('releases a ticket that was popped but never held, without counting an attempt', async () => {
        const p = await product();
        deadRun(p, false);
        p.prompt('todo', 'ready', 'DO: move in-progress');

        expect(await run(p)).toMatchObject({ recovered: ['DEV-1'], started: ['DEV-1'] });
        expect((await notified(p))[0]).toMatch(/^warn \[dispatch-test\] DEV-1: The run gone never started, so it was released/);
        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'in-progress' });
        expect(readRecord(p.config, 'DEV-1')).toEqual({ ticket: 'DEV-1', attempts: {}, conflicts: [] });
    });

    it('says when there was no hold left to abort', async () => {
        const p = await product();
        deadRun(p, true);
        p.cli('dispatch', 'abort', 'DEV-1', '--reason', 'the owner ended it');
        p.prompt('todo', 'ready', 'DO: move in-progress');

        expect(await run(p)).toMatchObject({ recovered: ['DEV-1'] });
        expect((await notified(p))[0]).toMatch(/^warn \[dispatch-test\] DEV-1: The run gone stopped without finishing, and it was no longer held/);
    });
});
