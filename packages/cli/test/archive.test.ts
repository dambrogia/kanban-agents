import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { KanbanClient, MANIFEST, readTar, writeTar } from '@kanban-agents/client';
import { spawnTestServer, type SpawnedTestServer } from '@kanban-agents/server/testing';
import { fakeS3 } from './support/fake-s3.js';

// each test starts servers and runs the CLI several times, which takes more than 5 s on a busy machine
vi.setConfig({ testTimeout: 60_000 });

const bin = fileURLToPath(new URL('../dist/bin/console.js', import.meta.url));
const exampleConfig = () => JSON.parse(fs.readFileSync(new URL('../../core/example.config.json', import.meta.url), 'utf8'));

function tempDir(): string {
    const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-cli-archive-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/**
 * The built CLI, run without blocking, so a fake server in this process can answer it. It gets only HOME, the
 * server and token given, and env.
 */
function cli(home: string, server?: { url: string; token: string }) {
    return (args: string[], env: Record<string, string> = {}) => new Promise<{ code: number; out: string; err: string }>((resolve) => {
        const base = server === undefined ? {} : { KANBAN_URL: server.url, KANBAN_TOKEN: server.token };
        execFile(process.execPath, [bin, ...args], { cwd: home, env: { HOME: home, PATH: process.env.PATH, ...base, ...env } }, (error, out, err) => {
            resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1, out, err });
        });
    });
}

async function server(config?: unknown): Promise<SpawnedTestServer> {
    const started = await spawnTestServer(config);
    onTestFinished(() => started.close());
    return started;
}

/** A server with tickets, a comment, an attachment and a blocker. */
async function filled() {
    const source = await server(exampleConfig());
    const api = new KanbanClient({ url: source.url, token: source.human });
    const first = await api.createTicket({ board: 'DEV', title: 'Login', priority: 1, content: '# Login\n', tags: { area: 'ui' } });
    const second = await api.createTicket({ board: 'DEV', title: 'Signup', priority: 2 });
    await api.comment(first.id, 'halfway');
    await api.attach(first.id, 'reviews/1.md', new TextEncoder().encode('PASS'));
    await api.block(second.id, { ticket: first.id });
    return { source, api };
}

describe('kanban export and import', () => {
    it('saves the server into a folder, and restores it into an empty server', async () => {
        const { source, api } = await filled();
        const home = tempDir();
        const dir = join(home, 'export');

        const exported = await cli(home, { url: source.url, token: source.human })(['export', dir]);

        expect(exported.code).toBe(0);
        expect(JSON.parse(exported.out)).toMatchObject({ dir, exportedAt: expect.any(String), configs: 1, tickets: 2, attachments: 1, log: expect.any(Number) });
        expect(fs.readFileSync(join(dir, 'tickets/DEV-1/ticket.md'), 'utf8')).toBe('# Login\n');
        expect(fs.readFileSync(join(dir, 'tickets/DEV-1/attachments/reviews/1.md'), 'utf8')).toBe('PASS');
        expect(fs.existsSync(join(dir, 'manifest.json'))).toBe(true);
        // no folder is left from writing it
        expect(fs.readdirSync(home)).toEqual(['export']);

        const target = await server();
        const imported = await cli(home, { url: target.url, token: target.human })(['import', dir]);

        expect(imported.code).toBe(0);
        expect(JSON.parse(imported.out)).toMatchObject({ exportedBy: 'human', configs: 1, tickets: 2, attachments: 1 });
        const restored = new KanbanClient({ url: target.url, token: target.human });
        expect(await restored.log('DEV-1')).toEqual(await api.log('DEV-1'));
        expect(new TextDecoder().decode(await restored.attachment('DEV-1', 'reviews/1.md'))).toBe('PASS');
        expect((await restored.ticket('DEV-2')).blockedBy).toMatchObject([{ ticket: 'DEV-1' }]);

        // an export of the restored server has the same tickets
        const again = join(home, 'again');
        expect((await cli(home, { url: target.url, token: target.human })(['export', again])).code).toBe(0);
        expect(fs.readFileSync(join(again, 'tickets/DEV-1/ticket.json'), 'utf8')).toBe(fs.readFileSync(join(dir, 'tickets/DEV-1/ticket.json'), 'utf8'));
    });

    it('exports into an empty folder, but never over one with files', async () => {
        const { source } = await filled();
        const home = tempDir();
        const run = cli(home, { url: source.url, token: source.human });
        fs.mkdirSync(join(home, 'empty'));
        fs.mkdirSync(join(home, 'full'));
        fs.writeFileSync(join(home, 'full', 'keep.txt'), 'mine');

        expect((await run(['export', join(home, 'empty')])).code).toBe(0);
        expect(fs.existsSync(join(home, 'empty', 'manifest.json'))).toBe(true);

        const refused = await run(['export', join(home, 'full')]);
        expect(refused.code).toBe(1);
        expect(refused.err).toMatch(/full exists and isn't an empty folder/);
        expect(fs.readdirSync(join(home, 'full'))).toEqual(['keep.txt']);
    });

    it('leaves no folder when the export is cut off on the way, or ends without its manifest', async () => {
        const { source } = await filled();
        const response = await fetch(`${source.url}/admin/export`, { headers: { Authorization: `Bearer ${source.human}` } });
        const tar = Buffer.from(await response.arrayBuffer());
        const files: { path: string; bytes: Uint8Array }[] = [];

        for await (const entry of readTar((async function* () { yield tar; })())) {
            files.push(entry);
        }

        const chunks: Uint8Array[] = [];

        for await (const chunk of writeTar(files.filter((file) => file.path !== MANIFEST))) {
            chunks.push(chunk);
        }

        // a real export: cut off in the middle, and whole but for its manifest
        for (const [body, message] of [[tar.subarray(0, tar.length - 1536), /cut off/], [Buffer.concat(chunks), /no manifest/]] as const) {
            const fake = createServer((_request, reply) => {
                reply.writeHead(200, { 'Content-Type': 'application/x-tar' }).end(body);
            });
            await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
            onTestFinished(() => new Promise<void>((resolve) => fake.close(() => resolve())));
            const home = tempDir();

            const result = await cli(home, { url: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`, token: 'kanban_x' })(['export', join(home, 'export')]);

            expect(result.code).toBe(1);
            expect(result.err).toMatch(message);
            expect(fs.readdirSync(home)).toEqual([]);
        }
    });

    it('exports into the empty folder it runs in, keeping that folder', async () => {
        const { source } = await filled();
        const home = tempDir();
        const here = join(home, 'here');
        fs.mkdirSync(here);
        const before = fs.statSync(here).ino;

        const result = await cli(here, { url: source.url, token: source.human })(['export', '.']);

        expect(result.code, result.err).toBe(0);
        expect(fs.existsSync(join(here, 'manifest.json'))).toBe(true);
        expect(fs.existsSync(join(here, 'tickets/DEV-1/ticket.md'))).toBe(true);
        // the same folder, so a shell in it still sees the files; nothing is left beside it
        expect(fs.statSync(here).ino).toBe(before);
        expect(fs.readdirSync(home)).toEqual(['here']);
    });

    it('refuses a folder that changed since the export, before sending anything', async () => {
        const { source } = await filled();
        const home = tempDir();
        const dir = join(home, 'export');
        await cli(home, { url: source.url, token: source.human })(['export', dir]);
        const target = await server();
        const run = cli(home, { url: target.url, token: target.human });
        const markdown = join(dir, 'tickets/DEV-1/ticket.md');
        const original = fs.readFileSync(markdown);
        fs.writeFileSync(markdown, '# Changed\n');

        const changed = await run(['import', dir]);

        expect(changed.code).toBe(1);
        expect(changed.err).toMatch(/ticket\.md differs from the manifest: it was changed since the export/);

        // nothing reached the server, which is still empty
        fs.writeFileSync(markdown, original);
        expect((await run(['import', dir])).code).toBe(0);
    });

    it('refuses a folder without a manifest, and a server that isn\'t empty', async () => {
        const { source } = await filled();
        const home = tempDir();
        const dir = join(home, 'export');
        const run = cli(home, { url: source.url, token: source.human });
        await run(['export', dir]);

        const notEmpty = await run(['import', dir]);
        expect(notEmpty.code).toBe(5);
        expect(notEmpty.err).toMatch(/already has tickets/);

        fs.rmSync(join(dir, 'manifest.json'));
        const noManifest = await run(['import', dir]);
        expect(noManifest.code).toBe(1);
        expect(noManifest.err).toMatch(/Can't read .*manifest\.json/);
    });

    it('is only for the owner', async () => {
        const { source } = await filled();
        const home = tempDir();

        const result = await cli(home, { url: source.url, token: source.dispatcher })(['export', join(home, 'export')]);

        expect(result.code).toBe(7);
        expect(fs.existsSync(join(home, 'export'))).toBe(false);
    });
});

describe('kanban backup', () => {
    it('lists export, list and import', async () => {
        const result = await cli(tempDir())(['backup', '--help']);

        expect(result.code).toBe(0);
        expect(result.out).toMatch(/export \[options\]/);
        expect(result.out).toMatch(/list \[options\]/);
        expect(result.out).toMatch(/import \[options\] \[key\]/);
    });

    it('exits 4 without a bucket, or with a config file that isn\'t there', async () => {
        const home = tempDir();
        const run = cli(home, { url: 'http://127.0.0.1:1', token: 'kanban_x' });

        const noBucket = await run(['backup', 'list']);
        expect(noBucket.code).toBe(4);
        expect(noBucket.err).toMatch(/No bucket for backups/);

        const missing = await run(['backup', 'list', '--config', join(home, 'none.json')]);
        expect(missing.code).toBe(4);
        expect(missing.err).toMatch(/Can't read .*none\.json/);

        const fromEnv = await run(['backup', 'list'], { KANBAN_BACKUP_CONFIG: join(home, 'none.json') });
        expect(fromEnv.code).toBe(4);
    });

    it('backs up to an S3-compatible bucket, lists it, and restores the latest into an empty server', async () => {
        const s3 = await fakeS3();
        onTestFinished(() => s3.close());
        const { source } = await filled();
        const home = tempDir();
        fs.mkdirSync(join(home, '.config/kanban'), { recursive: true });
        fs.writeFileSync(join(home, '.config/kanban/backup.json'), JSON.stringify({ bucket: 'backups', endpoint: s3.endpoint, forcePathStyle: true }));
        const credentials = { AWS_ACCESS_KEY_ID: 'test-key', AWS_SECRET_ACCESS_KEY: 'test-secret' };

        const exported = await cli(home, { url: source.url, token: source.human })(['backup', 'export', '--prefix', 'hourly'], credentials);

        expect(exported.code).toBe(0);
        const uploaded = JSON.parse(exported.out);
        expect(uploaded).toMatchObject({ key: expect.stringMatching(/^hourly\/kanban-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z\.tar\.gz$/), tickets: 2, attachments: 1 });
        expect(s3.objects.get(`backups/${uploaded.key}`)!.headers['content-type']).toBe('application/gzip');

        const listed = await cli(home)(['backup', 'list', '--prefix', 'hourly'], credentials);
        expect(listed.code).toBe(0);
        expect(JSON.parse(listed.out)).toEqual([{ key: uploaded.key, bytes: uploaded.bytes, modifiedAt: expect.any(String) }]);
        expect(JSON.parse((await cli(home)(['backup', 'list', '--prefix', 'daily'], credentials)).out)).toEqual([]);

        const target = await server();
        const imported = await cli(home, { url: target.url, token: target.human })(['backup', 'import', '--prefix', 'hourly'], credentials);

        expect(imported.code).toBe(0);
        expect(JSON.parse(imported.out)).toMatchObject({ key: uploaded.key, tickets: 2, attachments: 1 });
        expect((await new KanbanClient({ url: target.url, token: target.human }).ticket('DEV-1')).title).toBe('Login');
    });
});
