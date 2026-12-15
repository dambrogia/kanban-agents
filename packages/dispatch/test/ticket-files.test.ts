import * as fs from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tick } from '#src/tick';
import { notified, product, type Product } from './support/product.js';

const run = (p: Product) => tick(p.config, { wait: true });
const types = (p: Product, id = 'DEV-1') => p.cli('ticket', 'view', id).log.map(({ type }: { type: string }) => type);
const attachments = (p: Product, id = 'DEV-1') => p.cli('ticket', 'view', id).attachments.map(({ name }: { name: string }) => name);
const attachment = (p: Product, name: string, id = 'DEV-1') => execAttachment(p, id, name);

function execAttachment(p: Product, id: string, name: string): string {
    const out = join(p.config.stateDir, 'out', name);
    p.cliRaw('ticket', 'attachment', id, name, '--out', out);
    return fs.readFileSync(out, 'utf8');
}

afterEach(() => {
    delete process.env.TEST_OWNER_TOKEN;
});

describe('ticket files in the worktree', () => {
    it("are where KANBAN_TICKET_DIR and {{TICKET_PATH}} say, and are the ticket's markdown", async () => {
        const p = await product();
        const seen = join(p.config.stateDir, 'seen');
        fs.mkdirSync(seen, { recursive: true });
        p.prompt('todo', 'ready',
            `DO: write ${seen}/path.txt {{TICKET_PATH}}`,
            `DO: env ${seen}/env.json`,
            `DO: read-ticket ${seen}/ticket.md`,
            `DO: view-ticket ${seen}/view.json`,
            'DO: move in-progress');
        p.cliRaw('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready', '--file', '-', { input: '# The spec\n' });
        await run(p);

        const env = JSON.parse(fs.readFileSync(join(seen, 'env.json'), 'utf8'));
        expect(env.KANBAN_TICKET_DIR).toMatch(/\.kanban\/ticket$/);
        expect(fs.readFileSync(join(seen, 'path.txt'), 'utf8').trim()).toBe(join(env.KANBAN_TICKET_DIR, 'ticket.md'));
        expect(fs.readFileSync(join(seen, 'ticket.md'), 'utf8')).toBe('# The spec\n');

        // in the run, view of its own ticket says where the files are. Outside, there are no paths
        const view = JSON.parse(fs.readFileSync(join(seen, 'view.json'), 'utf8'));
        expect(view).toMatchObject({ path: join(env.KANBAN_TICKET_DIR, 'ticket.md'), attachmentsPath: join(env.KANBAN_TICKET_DIR, 'attachments') });
        expect(p.cli('ticket', 'view', 'DEV-1')).not.toHaveProperty('path');
        expect(p.cli('ticket', 'view', 'DEV-1')).not.toHaveProperty('attachmentsPath');
    });

    it('send back what the agent changed, added and deleted, and are never committed', async () => {
        const p = await product();
        p.prompt('todo', 'ready',
            'DO: edit-ticket # Done by the agent',
            'DO: attach review.md looks good',
            'DO: attach shots/1.txt first shot',
            'DO: rm old.md',
            'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        p.cliRaw('ticket', 'attach', 'DEV-1', '-', '--name', 'old.md', { input: 'old\n' });
        p.cliRaw('ticket', 'attach', 'DEV-1', '-', '--name', 'keep.md', { input: 'keep\n' });
        await run(p);

        expect(p.content('DEV-1')).toBe('# Done by the agent\n');
        expect(attachments(p)).toEqual(['keep.md', 'review.md', 'shots/1.txt']);
        expect(attachment(p, 'shots/1.txt')).toBe('first shot\n');
        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'in-progress' });

        // the unchanged attachment is not sent again: only the two attaches before the run, and the run's own two
        expect(types(p).filter((type: string) => type === 'attach')).toHaveLength(4);
        expect(p.cli('ticket', 'view', 'DEV-1').log.filter((entry: { type: string; name?: string }) => entry.name === 'keep.md')).toHaveLength(1);

        // nothing of .kanban/ got into git, in the merge or anywhere in the main checkout
        expect(p.git('ls-tree', '-r', '--name-only', 'HEAD').split('\n').filter((file) => file.startsWith('.kanban'))).toEqual([]);
        expect(fs.existsSync(join(p.repo, '.kanban'))).toBe(false);
    });

    it("keep both versions when the owner changed the markdown during the run", async () => {
        const p = await product();
        process.env.TEST_OWNER_TOKEN = p.human;
        p.prompt('todo', 'ready', 'DO: edit-ticket the agent', 'DO: owner-edit the owner', 'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(p.content('DEV-1')).toBe('the owner\n');
        const kept = attachments(p).find((name: string) => /^ticket-run-[0-9a-f]{8}\.md$/.test(name));
        expect(kept).toBeDefined();
        expect(attachment(p, kept!)).toBe('the agent\n');
        expect(p.cli('ticket', 'view', 'DEV-1').log.find((entry: { type: string }) => entry.type === 'comment'))
            .toMatchObject({ comment: expect.stringContaining('ticket.md') });
        // a conflict on the files doesn't fail the run
        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'in-progress' });
        expect((await notified(p)).some((line) => line.startsWith('info [dispatch-test] DEV-1: ticket.md changed during the run'))).toBe(true);
    });

    it('keep both versions of an attachment, and the owner\'s when the agent deleted it', async () => {
        const p = await product();
        process.env.TEST_OWNER_TOKEN = p.human;
        p.prompt('todo', 'ready',
            'DO: attach spec.md the agent',
            'DO: owner-attach spec.md the owner',
            'DO: rm notes.md',
            'DO: owner-attach notes.md changed by the owner',
            'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        p.cliRaw('ticket', 'attach', 'DEV-1', '-', '--name', 'spec.md', { input: 'start\n' });
        p.cliRaw('ticket', 'attach', 'DEV-1', '-', '--name', 'notes.md', { input: 'notes\n' });
        await run(p);

        expect(attachment(p, 'spec.md')).toBe('the owner\n');
        const kept = attachments(p).find((name: string) => /^spec\.md\.run-[0-9a-f]{8}$/.test(name));
        expect(kept).toBeDefined();
        expect(attachment(p, kept!)).toBe('the agent\n');
        expect(attachment(p, 'notes.md')).toBe('changed by the owner\n');
        expect(p.cli('ticket', 'view', 'DEV-1').log.find((entry: { type: string }) => entry.type === 'comment'))
            .toMatchObject({ comment: expect.stringMatching(/attachments\/notes\.md.*attachments\/spec\.md|attachments\/spec\.md.*attachments\/notes\.md/) });
    });

    it('fail the run when one is over a size limit, and nothing is merged', async () => {
        const p = await product();
        p.board((value) => { value.limits = { ticketBytes: 100 }; });
        p.prompt('todo', 'ready', 'DO: write work.txt done', 'DO: big-ticket 200', 'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        const ticket = p.cli('ticket', 'view', 'DEV-1');
        expect(ticket).toMatchObject({ status: 'ready', hold: null, pendingMove: null });
        expect(ticket.log.find((entry: { type: string }) => entry.type === 'abort'))
            .toMatchObject({ reason: expect.stringContaining("the ticket's files could not be saved") });
        expect(fs.existsSync(join(p.repo, 'work.txt'))).toBe(false);
        expect(p.content('DEV-1')).toBe('');
    });
});
