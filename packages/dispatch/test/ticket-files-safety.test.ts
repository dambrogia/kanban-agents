import * as fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { paths, readRecord } from '#src/state';
import { tick } from '#src/tick';
import { hooks, product, type Product } from './support/product.js';

const run = (p: Product) => tick(p.config, { wait: true });
const view = (p: Product, id = 'DEV-1') => p.cli('ticket', 'view', id);
const attachments = (p: Product, id = 'DEV-1') => view(p, id).attachments.map(({ name }: { name: string }) => name);
const lastAbort = (p: Product, id = 'DEV-1') => [...view(p, id).log].reverse().find((entry: { type: string }) => entry.type === 'abort');

function attachmentBytes(p: Product, name: string, id = 'DEV-1'): Buffer {
    const out = join(p.config.stateDir, 'out', name);
    p.cliRaw('ticket', 'attachment', id, name, '--out', out);
    return fs.readFileSync(out);
}

afterEach(() => {
    delete process.env.TEST_OWNER_TOKEN;
});

describe('ticket files that could reach outside the worktree', () => {
    it('fail the run when an attachment is a link, to a file or a folder, and send nothing from outside', async () => {
        const p = await product();
        const outside = join(p.config.stateDir, 'outside');
        fs.mkdirSync(join(outside, 'folder'), { recursive: true });
        fs.writeFileSync(join(outside, 'secret.json'), '{"token":"kanban_SECRET"}');
        fs.writeFileSync(join(outside, 'folder', 'more.txt'), 'more');
        p.prompt('todo', 'ready',
            `DO: sh ln -s ${join(outside, 'secret.json')} "$KANBAN_TICKET_DIR/attachments/leak.json"`,
            `DO: sh ln -s ${join(outside, 'folder')} "$KANBAN_TICKET_DIR/attachments/dir"`,
            'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(attachments(p)).toEqual([]);
        expect(view(p)).toMatchObject({ status: 'ready' });
        expect(lastAbort(p).reason).toMatch(/is a link/);
        expect(JSON.stringify(view(p).log)).not.toContain('kanban_SECRET');
    });

    it('refuse a .kanban that the agent swapped for a link: nothing is committed, and the next run writes nothing through it', async () => {
        const p = await product();
        const target = join(p.config.stateDir, 'target');
        fs.mkdirSync(join(target, 'ticket'), { recursive: true });
        fs.writeFileSync(join(target, 'ticket', 'precious.txt'), 'keep me');
        p.prompt('todo', 'ready', 'DO: write work.txt done', `DO: sh rm -rf .kanban && ln -s ${target} .kanban`, 'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(view(p)).toMatchObject({ status: 'ready' });
        expect(lastAbort(p).reason).toMatch(/\.kanban.*link/);
        // the link isn't in git, so no later worktree has it
        expect(p.git('ls-tree', '-r', '--name-only', 'HEAD').split('\n')).not.toContain('.kanban');
        expect(p.git('ls-tree', '-r', '--name-only', 'kanban/DEV-1').split('\n')).not.toContain('.kanban');

        // the next run starts clean, and leaves the link's target alone
        fs.rmSync(paths(p.config).backoff(), { force: true });
        p.prompt('todo', 'ready', 'DO: move in-progress');
        p.cli('ticket', 'edit', 'DEV-1', '--delay-minutes=0');
        await run(p);
        expect(view(p)).toMatchObject({ status: 'in-progress' });
        expect(fs.readdirSync(join(target, 'ticket'))).toEqual(['precious.txt']);
    });

    it('fail the run in a repository where .kanban is committed', async () => {
        const p = await product();
        fs.mkdirSync(join(p.repo, '.kanban'));
        fs.writeFileSync(join(p.repo, '.kanban', 'x'), 'tracked');
        p.git('add', '-f', '.kanban');
        p.git('commit', '-q', '-m', 'track .kanban');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(view(p)).toMatchObject({ status: 'ready' });
        expect(lastAbort(p).reason).toMatch(/\.kanban is committed/);
    });
});

describe('the sync of ticket files', () => {
    it('fails the run before uploading an attachment over the limit, with the reason', async () => {
        const p = await product();
        p.board((value) => { value.limits = { attachmentBytes: 100 }; });
        p.prompt('todo', 'ready', `DO: sh head -c 1000 /dev/zero > "$KANBAN_TICKET_DIR/attachments/big.bin"`, 'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(attachments(p)).toEqual([]);
        expect(lastAbort(p).reason).toMatch(/big\.bin is 1000 bytes, but the most is 100/);
    });

    it('deletes first, so a folder can become a file and a name can change its case', async () => {
        const p = await product();
        p.prompt('todo', 'ready',
            'DO: sh rm -r "$KANBAN_TICKET_DIR/attachments/a" && echo file > "$KANBAN_TICKET_DIR/attachments/a"',
            'DO: sh mv "$KANBAN_TICKET_DIR/attachments/b.md" "$KANBAN_TICKET_DIR/attachments/B.md"',
            'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        p.cliRaw('ticket', 'attach', 'DEV-1', '-', '--name', 'a/b.md', { input: 'in a folder\n' });
        p.cliRaw('ticket', 'attach', 'DEV-1', '-', '--name', 'b.md', { input: 'lower\n' });
        await run(p);

        expect(view(p)).toMatchObject({ status: 'in-progress' });
        expect(attachments(p)).toEqual(['B.md', 'a']);
        expect(attachmentBytes(p, 'a').toString()).toBe('file\n');
        expect(attachmentBytes(p, 'B.md').toString()).toBe('lower\n');
    });

    it('sees no conflict when the agent also saved the same markdown through the CLI', async () => {
        const p = await product();
        p.prompt('todo', 'ready', 'DO: cli-edit-ticket # Done twice', 'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        expect(p.content('DEV-1')).toBe('# Done twice\n');
        expect(attachments(p)).toEqual([]);
        expect(view(p).log.filter((entry: { type: string }) => entry.type === 'comment')).toEqual([]);
    });

    it.each([
        ['exits with an error', ['DO: edit-ticket # Half done', 'DO: exit 1'], {}],
        ['times out', ['DO: edit-ticket # Half done', 'DO: sleep 5000'], { timeoutMinutes: 0.02 }],
    ])('saves nothing when the agent %s', async (_, lines, settings) => {
        const p = await product(settings);
        p.prompt('todo', 'ready', ...lines);
        p.cliRaw('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready', '--file', '-', { input: '# The spec\n' });
        await run(p);

        expect(p.content('DEV-1')).toBe('# The spec\n');
        expect(view(p)).toMatchObject({ status: 'ready' });
    });

    it('round-trips binary and empty attachments, and deletes a subfolder', async () => {
        const p = await product();
        p.prompt('todo', 'ready',
            'DO: binary bytes.bin',
            'DO: empty empty.txt',
            'DO: sh rm -r "$KANBAN_TICKET_DIR/attachments/old"',
            'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        p.cliRaw('ticket', 'attach', 'DEV-1', '-', '--name', 'old/1.md', { input: 'one\n' });
        p.cliRaw('ticket', 'attach', 'DEV-1', '-', '--name', 'old/2.md', { input: 'two\n' });
        await run(p);

        expect(attachments(p)).toEqual(['bytes.bin', 'empty.txt']);
        expect([...attachmentBytes(p, 'bytes.bin')]).toEqual(Array.from({ length: 256 }, (_, byte) => byte));
        expect(attachmentBytes(p, 'empty.txt').length).toBe(0);
    });

    it('fails the run with a reason when the agent token stops working before the sync', async () => {
        const p = await product();
        process.env.TEST_OWNER_TOKEN = p.human;
        p.prompt('todo', 'ready', 'DO: edit-ticket # Lost', 'DO: revoke-own-token');
        p.cliRaw('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready', '--file', '-', { input: '# The spec\n' });
        await run(p);

        expect(p.content('DEV-1')).toBe('# The spec\n');
        expect(lastAbort(p).reason).toMatch(/the ticket's files could not be saved/);
        expect(readRecord(p.config, 'DEV-1').attempts).toEqual({ ready: 1 });
    });

    it('treats a server error during the sync as the server being down, not as a failed run', async () => {
        const p = await product();
        // a proxy that answers 500 to the markdown's save, and passes everything else on
        const real = p.url;
        const proxy = createServer(async (request, response) => {
            if (request.method === 'PATCH' && request.url === '/tickets/DEV-1') {
                response.writeHead(500, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify({ error: 'InternalError', message: 'broken', code: 1 }));
                return;
            }

            const chunks: Buffer[] = [];
            for await (const chunk of request) {
                chunks.push(chunk as Buffer);
            }

            const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => name !== 'host' && name !== 'connection'));
            const forwarded = await fetch(`${real}${request.url}`, {
                method: request.method!, headers: headers as Record<string, string>,
                ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
            });
            response.writeHead(forwarded.status, Object.fromEntries(forwarded.headers));
            response.end(Buffer.from(await forwarded.arrayBuffer()));
        });
        await new Promise<void>((done) => proxy.listen(0, '127.0.0.1', done));
        const savedUrl = process.env.KANBAN_URL;
        process.env.KANBAN_URL = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

        try {
            p.prompt('todo', 'ready', 'DO: edit-ticket # Saved later', 'DO: move in-progress');
            p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
            await run(p);
        } finally {
            process.env.KANBAN_URL = savedUrl;
            await new Promise((done) => proxy.close(done));
        }

        const record = readRecord(p.config, 'DEV-1');
        expect(record.run).toMatchObject({ unreachable: true });
        expect(record.attempts).toEqual({});
        expect(fs.existsSync(paths(p.config).backoff())).toBe(true);
        expect(hooks(p).some((line) => line.includes("can't be reached, during the run of DEV-1"))).toBe(true);
    });
});
