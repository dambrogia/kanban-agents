import { describe, expect, it } from 'vitest';
import { ForbiddenError, MoveError, type Actor, type Kanban } from '@kanban-agents/core';
import { tempKanban } from './support/kanban.js';

/** in-review is where people decide. */
async function setup() {
    const made = await tempKanban((value) => {
        value.boards.development.columns.review.statuses['in-review'].hitl = 'by-design';
    });
    const outbox = () => made.storage.transaction((tx) => tx.outbox.list(50));

    return { ...made, outbox };
}

const owner: Actor = { tokenId: 'h1', name: 'human', role: 'human', scope: null };
const dispatcher: Actor = { tokenId: 'd1', name: 'dispatch-dev', role: 'dispatcher', scope: null };

/** DEV-1 popped and held by the dispatcher, with an agent bound to that hold. */
async function heldWithAgent(kanban: Kanban): Promise<Kanban> {
    await kanban.createTicket('development', { title: 'Fix login', priority: 1, status: 'ready' });
    await kanban.as(dispatcher).pop(['development']);
    const { ticket } = await kanban.as(dispatcher).hold('DEV-1', 'dispatch-dev:r1');

    return kanban.as({ tokenId: 'a1', name: 'builder (DEV-1 r1)', role: 'agent', scope: { ticket: 'DEV-1', agent: 'builder', run: 'r1', holdAt: ticket.hold!.at } });
}

describe('notifications from changes', () => {
    it('tell the owner once a move by someone else arrives where people decide', async () => {
        const { kanban, outbox } = await setup();
        const agent = await heldWithAgent(kanban);

        await kanban.as(owner).update('DEV-1', {});
        await agent.move('DEV-1', 'in-progress');
        // only recorded while held: nothing arrives yet
        expect(await outbox()).toEqual([]);

        await kanban.as(dispatcher).commit('DEV-1');
        await kanban.as(owner).move('DEV-1', 'in-review');
        expect(await outbox()).toEqual([]);

        await kanban.as(owner).move('DEV-1', 'in-progress');
        await kanban.as(dispatcher).pop(['development']);
        const { ticket } = await kanban.as(dispatcher).hold('DEV-1', 'dispatch-dev:r2');
        const second = kanban.as({ tokenId: 'a2', name: 'reviewer (DEV-1 r2)', role: 'agent', scope: { ticket: 'DEV-1', agent: 'reviewer', run: 'r2', holdAt: ticket.hold!.at } });
        await second.move('DEV-1', 'in-review');
        const arrived = await kanban.as(dispatcher).commit('DEV-1');

        const notes = await outbox();
        expect(notes).toHaveLength(1);
        expect(notes[0]).toMatchObject({
            key: `waiting:DEV-1:in-review:${arrived.ticket.version}`,
            level: 'action',
            message: 'DEV-1 "Fix login" is waiting on you in In Review',
            ticket: 'DEV-1',
        });
    });

    it('tell the owner when an agent blocks on a reason, not on a ticket, and not for a dispatcher', async () => {
        const { kanban, outbox } = await setup();
        const agent = await heldWithAgent(kanban);
        await kanban.createTicket('development', { title: 'API', priority: 2, status: 'ready' });

        await agent.block('DEV-1', { ticket: 'DEV-2' });
        expect(await outbox()).toEqual([]);

        const blocked = await agent.block('DEV-1', { reason: 'Owner: the Resend key' });
        await kanban.as(dispatcher).block('DEV-2', { reason: '2 runs failed' });

        const notes = await outbox();
        expect(notes).toHaveLength(1);
        expect(notes[0]).toMatchObject({
            key: `asks:DEV-1:${blocked.ticket.version}`,
            level: 'action',
            message: 'DEV-1 "Fix login" is waiting on you: Owner: the Resend key',
            ticket: 'DEV-1',
        });
    });

    it('add nothing for a change that fails', async () => {
        const { kanban, outbox } = await setup();
        const agent = await heldWithAgent(kanban);

        // no edge from ready to in-review
        await expect(agent.move('DEV-1', 'in-review')).rejects.toThrow(MoveError);
        // an agent on a ticket that isn't its own
        await kanban.createTicket('development', { title: 'API', priority: 2, status: 'ready' });
        await expect(agent.block('DEV-2', { reason: 'Owner: a key' })).rejects.toThrow(ForbiddenError);

        expect(await outbox()).toEqual([]);
    });
});

describe('notifications from the owner', () => {
    it("don't come back to the owner from their own recorded move, but do from an agent's", async () => {
        const { kanban, outbox } = await setup();
        await heldWithAgent(kanban);

        // the owner moves the held ticket on: only recorded, then applied by the dispatcher's commit
        await kanban.as(dispatcher).commit('DEV-1');
        await kanban.as(owner).move('DEV-1', 'in-progress');
        await kanban.as(dispatcher).pop(['development']);
        await kanban.as(dispatcher).hold('DEV-1', 'dispatch-dev:r2');
        const recorded = await kanban.as(owner).move('DEV-1', 'in-review');
        expect(recorded.ticket.pendingMove).toMatchObject({ to: 'in-review', owner: true });

        await kanban.as(dispatcher).commit('DEV-1');
        expect(await outbox()).toEqual([]);

        // the same through an agent's recorded move does notify
        await kanban.as(owner).move('DEV-1', 'in-progress');
        await kanban.as(dispatcher).pop(['development']);
        const { ticket } = await kanban.as(dispatcher).hold('DEV-1', 'dispatch-dev:r3');
        const agent = kanban.as({ tokenId: 'a3', name: 'reviewer (DEV-1 r3)', role: 'agent', scope: { ticket: 'DEV-1', agent: 'reviewer', run: 'r3', holdAt: ticket.hold!.at } });
        const moved = await agent.move('DEV-1', 'in-review');
        expect(moved.ticket.pendingMove?.owner).toBeUndefined();
        await kanban.as(dispatcher).commit('DEV-1');

        expect((await outbox()).map((note) => note.key)).toEqual([expect.stringMatching(/^waiting:DEV-1:in-review:/)]);
    });
});

describe('tickets created where people decide', () => {
    /** triage is a second start status, where the owner decides. */
    async function triage() {
        const made = await tempKanban((value) => {
            value.boards.development.columns.todo.statuses.triage = {
                label: 'Triage', staleAfterMinutes: null, takenStaleAfterMinutes: null, hitl: 'by-design', edges: { ready: 'Accepted' },
            };
        });

        return { ...made, outbox: () => made.storage.transaction((tx) => tx.outbox.list(50)) };
    }

    it('notify once, unless the owner filed them', async () => {
        const { kanban, outbox } = await triage();

        await kanban.as(owner).createTicket('development', { title: 'Mine', priority: 1, status: 'triage' });
        expect(await outbox()).toEqual([]);

        await kanban.as(dispatcher).createTicket('development', { title: 'Merge conflict', priority: 1, status: 'triage' });
        await kanban.createTicket('development', { title: 'Into ready', priority: 1, status: 'ready' });

        expect(await outbox()).toEqual([expect.objectContaining({
            key: expect.stringMatching(/^waiting:DEV-2:triage:1$/),
            level: 'action',
            message: 'DEV-2 "Merge conflict" is waiting on you in Triage',
            ticket: 'DEV-2',
        })]);
    });
});
