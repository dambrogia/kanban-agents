import { describe, expect, it } from 'vitest';
import { BlockedError, ConflictError, MoveError, WipLimitError } from '#src/service/errors';
import { tempBoard } from './support/kanban.js';

function held() {
    const { board } = tempBoard();
    const ticket = board.createTicket({ title: 'a', priority: 1, status: 'ready' });
    board.pop();
    board.ticket('DEV-1').hold('run-1');

    return { board, ticket: board.ticket('DEV-1') };
}

describe('holding a ticket', () => {
    it('needs it to be taken, and only one holder at a time', () => {
        const { board } = tempBoard();
        board.createTicket({ title: 'a', priority: 1, status: 'ready' });

        expect(() => board.ticket('DEV-1').hold('run-1')).toThrow('DEV-1 has to be taken before it can be held');
        board.pop();
        board.ticket('DEV-1').hold('run-1');
        expect(() => board.ticket('DEV-1').hold('run-2')).toThrow(/already held by run-1/);
        expect(board.ticket('DEV-1').meta.hold).toEqual({ by: 'run-1', at: expect.any(String) });
    });

    it('keeps it out of the queue, and out of the hands of release', () => {
        const { board, ticket } = held();

        expect(board.queue()).toEqual([]);
        expect(() => ticket.release()).toThrow(ConflictError);
        expect(() => ticket.release()).toThrow('DEV-1 is held by run-1. Use abort to end the hold');
    });

    it('records a move instead of making it, after the usual checks', () => {
        const { board, ticket } = held();

        expect(() => ticket.move('done')).toThrow(MoveError);
        ticket.move('in-progress', { comment: 'built', assignees: ['reviewer'] });
        ticket.move('backlog');
        ticket.move('in-progress', { comment: 'built', assignees: ['reviewer'] });

        const saved = board.ticket('DEV-1');
        expect(saved.meta).toMatchObject({
            status: 'ready',
            takenAt: expect.any(String),
            pendingMove: { to: 'in-progress', comment: 'built', assignees: ['reviewer'], at: expect.any(String) },
        });
        expect(saved.log().map(({ type }) => type)).toEqual(['take', 'hold', 'pending-move', 'pending-move', 'pending-move']);
        // only a real move counts as entering a status again
        expect(saved.visits()).toBe(1);
        expect(board.activity().map(({ type }) => type)).toEqual(['take']);
    });

    it('also checks blockers when recording', () => {
        const { board, ticket } = held();
        board.createTicket({ title: 'b', priority: 1 });
        ticket.block({ ticket: 'DEV-2' });

        expect(() => board.ticket('DEV-1').move('in-progress')).toThrow(BlockedError);
    });
});

describe('commit', () => {
    it('applies the recorded move and ends the hold', () => {
        const { board, ticket } = held();
        ticket.move('in-progress', { comment: 'built', assignees: ['reviewer'] });
        board.ticket('DEV-1').commit('dispatcher');

        const saved = board.ticket('DEV-1');
        expect(saved.meta).toMatchObject({ status: 'in-progress', takenAt: null, hold: null, pendingMove: null, assignees: ['reviewer'] });
        expect(saved.log().slice(-2)).toEqual([
            { type: 'commit', by: 'run-1', author: 'dispatcher', at: expect.any(String) },
            { type: 'move', from: 'ready', to: 'in-progress', comment: 'built', author: 'dispatcher', at: expect.any(String) },
        ]);
        expect(board.activity().at(-1)).toMatchObject({ type: 'move', from: 'ready', to: 'in-progress' });
        expect(board.queue().map(({ id }) => id)).toEqual(['DEV-1']);
    });

    it('only ends the hold when nothing was moved', () => {
        const { board, ticket } = held();
        ticket.commit();

        expect(board.ticket('DEV-1').meta).toMatchObject({ status: 'ready', takenAt: expect.any(String), hold: null });
    });

    it('checks the move again, and changes nothing if it no longer fits', () => {
        const { board, ticket } = held();
        ticket.move('in-progress');
        // the board fills up while the work is merged
        for (let i = 0; i < 3; i++) {
            board.createTicket({ title: 'b', priority: 1, status: 'ready' }).move('in-progress');
        }

        expect(() => board.ticket('DEV-1').commit()).toThrow(WipLimitError);
        expect(board.ticket('DEV-1').meta).toMatchObject({ status: 'ready', hold: { by: 'run-1' }, pendingMove: { to: 'in-progress' } });
    });

    it('fails on a ticket that is not held', () => {
        const { board } = tempBoard();
        board.createTicket({ title: 'a', priority: 1 });

        expect(() => board.ticket('DEV-1').commit()).toThrow('DEV-1 is not held');
        expect(() => board.ticket('DEV-1').abort('x')).toThrow('DEV-1 is not held');
    });

    it('tells blocked tickets when the move finishes the ticket', () => {
        const { board, ticket } = held();
        board.createTicket({ title: 'b', priority: 1 }).block({ ticket: 'DEV-1' });
        ticket.move('cancelled');
        expect(board.ticket('DEV-2').log().at(-1)?.type).toBe('block');

        board.ticket('DEV-1').commit();
        expect(board.ticket('DEV-2').log().at(-1)).toMatchObject({ type: 'blocker-finished', ticket: 'DEV-1' });
    });
});

describe('abort', () => {
    it('discards the recorded move and puts the ticket back in the queue', () => {
        const { board, ticket } = held();
        ticket.move('in-progress');
        board.ticket('DEV-1').abort('tests failed', 'dispatcher');

        const saved = board.ticket('DEV-1');
        expect(saved.meta).toMatchObject({ status: 'ready', takenAt: null, hold: null, pendingMove: null });
        expect(saved.log().at(-1)).toEqual({
            type: 'abort', reason: 'tests failed', discarded: 'in-progress', by: 'run-1', author: 'dispatcher', at: expect.any(String),
        });
        expect(board.activity().at(-1)).toMatchObject({ type: 'release', from: 'ready', to: 'ready' });
        expect(board.queue().map(({ id }) => id)).toEqual(['DEV-1']);
    });
});

describe('heartbeat', () => {
    it('is logged with the status, and restarts the stale clock', () => {
        const { board, ticket } = held();
        const before = ticket.meta.updatedAt;
        ticket.heartbeat('dispatcher');

        const saved = board.ticket('DEV-1');
        expect(saved.log().at(-1)).toEqual({ type: 'heartbeat', status: 'ready', author: 'dispatcher', at: saved.meta.updatedAt });
        expect(saved.meta.updatedAt >= before).toBe(true);
    });
});
