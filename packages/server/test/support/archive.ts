import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, vi } from 'vitest';
import { readTar, sha256, writeTar, type ArchiveEntry } from '@kanban-agents/api';
import type { Storage } from '@kanban-agents/core';
import { openStorage } from '@kanban-agents/store';
import { createToken } from '../../src/auth.js';
import { startServer } from '../../src/index.js';
import { caller, exampleConfig } from '../support.js';

/** The example config with a second board, OPS, on the same columns. */
export function twoBoards() {
    const config = exampleConfig();
    config.boards.operations = { ...structuredClone(config.boards.development), label: 'Operations', prefix: 'OPS' };
    return config;
}

/** A temp folder, removed after the test. */
export function tempDir(): string {
    const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-archive-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

export type Harness = Awaited<ReturnType<typeof harness>>;

/**
 * A server on this store (a sqlite file or a postgres URL) with a human and a dispatcher token, closed after the
 * test. Without config, it stays empty: what an import needs.
 */
export async function harness(location: string, config?: unknown) {
    const storage: Storage = openStorage(location);
    const running = await startServer(storage, '127.0.0.1:0', { workerSeconds: 0 });
    const human = (await createToken(storage, { name: 'human', role: 'human' })).token;
    const dispatcher = (await createToken(storage, { name: 'dispatch-test', role: 'dispatcher' })).token;
    onTestFinished(async () => {
        await running.close();
        await storage.close();
    });

    const call = caller({ url: running.url } as never);

    if (config !== undefined) {
        expect((await call(human, 'POST', '/admin/config', config)).status).toBe(200);
    }

    /** GET /admin/export, as bytes. */
    const exportTar = async (token = human) => {
        const response = await fetch(`${running.url}/admin/export`, { headers: { Authorization: `Bearer ${token}` } });
        return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
    };

    /** POST /admin/import, with the tar as the body. */
    const importTar = async (bytes: Uint8Array, token = human) => {
        const response = await fetch(`${running.url}/admin/import`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-tar' },
            body: bytes as never,
        });
        return { status: response.status, body: await response.json() as any };
    };

    return { url: running.url, storage, human, dispatcher, call, exportTar, importTar };
}

/** A tar's files, in order. */
export async function entriesOf(bytes: Uint8Array): Promise<ArchiveEntry[]> {
    const entries: ArchiveEntry[] = [];

    for await (const entry of readTar((async function* () { yield bytes; })())) {
        entries.push({ path: entry.path, bytes: new Uint8Array(entry.bytes) });
    }

    return entries;
}

export async function tarOf(entries: ArchiveEntry[]): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];

    for await (const chunk of writeTar(entries)) {
        chunks.push(chunk);
    }

    return Buffer.concat(chunks);
}

export const text = (value: string) => new TextEncoder().encode(value);
export const json = (entry: ArchiveEntry) => JSON.parse(new TextDecoder().decode(entry.bytes));
export const BINARY = new Uint8Array([0, 1, 2, 254, 255, 0, 137, 80, 78, 71]);

/**
 * Fills a server with two boards' worth of state:
 * - DEV-1: tags, three attachments (text, in a subfolder, binary), held by the dispatcher with an agent token, whose move is pending
 * - DEV-2: a comment, taken by the owner without a hold
 * - DEV-3: done and archived
 * - OPS-1: blocked by DEV-2 and by a reason
 * - a second config, and a dispatcher token for DEV only
 */
export async function populate(h: Harness) {
    const { call, human, dispatcher } = h;
    const ok = async (reply: Promise<{ status: number; body: any }>) => {
        const { status, body } = await reply;
        expect(status, JSON.stringify(body)).toBeLessThan(300);
        return body;
    };

    const second = twoBoards();
    second.boards.development.label = 'Development, second';
    await ok(call(human, 'POST', '/admin/config', second));

    await ok(call(human, 'POST', '/tickets', { board: 'DEV', title: 'Fix single sign on', priority: 1, status: 'ready', tags: { area: 'ui', size: 'light' }, content: '# Login\n\nSingle sign on fails.\n' }));
    await ok(call(human, 'POST', '/tickets', { board: 'DEV', title: 'API', priority: 2, status: 'ready' }));
    await ok(call(human, 'POST', '/tickets', { board: 'DEV', title: 'Old work', priority: 3 }));
    await ok(call(human, 'POST', '/tickets', { board: 'OPS', title: 'Deploy', priority: 2 }));

    await ok(call(human, 'PUT', '/tickets/DEV-1/attachments/spec.md', undefined, { bytes: text('# Spec\n\nKerberos is out.\n') }));
    await ok(call(human, 'PUT', `/tickets/DEV-1/attachments/${encodeURIComponent('reviews/round-1.md')}`, undefined, { bytes: text('PASS\n') }));
    await ok(call(human, 'PUT', `/tickets/DEV-1/attachments/${encodeURIComponent('shots/one.png')}`, undefined, { bytes: BINARY }));

    await ok(call(human, 'POST', '/tickets/DEV-2/comments', { comment: 'Looks big' }));
    await ok(call(human, 'POST', '/tickets/DEV-2/move', { to: 'in-progress', take: true }));

    for (const to of ['ready', 'in-progress', 'in-review', 'done']) {
        await ok(call(human, 'POST', '/tickets/DEV-3/move', { to }));
    }

    await ok(call(human, 'POST', '/tickets/OPS-1/block', { ticket: 'DEV-2' }));
    await ok(call(human, 'POST', '/tickets/OPS-1/block', { reason: 'Owner: a deploy key' }));

    // archived: finished, and unchanged for longer than the days given
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 40 * 86_400_000);
    const archived = await ok(call(human, 'POST', '/admin/archive', { days: 30 }));
    vi.useRealTimers();
    expect(archived.map((found: { id: string }) => found.id)).toEqual(['DEV-3']);

    const scoped = await ok(call(human, 'POST', '/admin/tokens', { name: 'dispatch-dev', role: 'dispatcher', boards: ['DEV'] }));

    expect((await ok(call(dispatcher, 'POST', '/dispatch/pop', { boards: ['DEV'] }))).id).toBe('DEV-1');
    await ok(call(dispatcher, 'POST', '/dispatch/tickets/DEV-1/hold', { by: 'run-1' }));
    const agent = await ok(call(dispatcher, 'POST', '/dispatch/agent-tokens', { ticket: 'DEV-1', run: 'r1', name: 'builder', minutes: 30 }));
    await ok(call(agent.token, 'POST', '/tickets/DEV-1/move', { to: 'in-progress', comment: 'Started' }));

    const held = (await call(human, 'GET', '/tickets/DEV-1')).body;
    expect(held).toMatchObject({ hold: { by: 'run-1' }, pendingMove: { to: 'in-progress' } });
    expect(held.takenAt).not.toBeNull();

    return { scoped: scoped.token as string, agent: agent.token as string };
}

export const IDS = ['DEV-1', 'DEV-2', 'DEV-3', 'OPS-1'];

/** What a client sees of the populated state: tickets, logs, attachments, activity, search and the config. */
export async function observe(h: Harness) {
    const { call, human } = h;
    const tickets: Record<string, any> = {};

    for (const id of IDS) {
        const details = (await call(human, 'GET', `/tickets/${id}`)).body;
        const attachments: Record<string, string> = {};

        for (const info of details.attachments) {
            const response = await fetch(`${h.url}/tickets/${id}/attachments/${encodeURIComponent(info.name)}`, { headers: { Authorization: `Bearer ${human}` } });
            attachments[info.name] = sha256(new Uint8Array(await response.arrayBuffer()));
        }

        tickets[id] = {
            details,
            content: (await call(human, 'GET', `/tickets/${id}/content`)).body,
            log: (await call(human, 'GET', `/tickets/${id}/log`)).body,
            attachments,
        };
    }

    return {
        tickets,
        activity: {
            DEV: (await call(human, 'GET', '/boards/DEV/activity?last=100')).body,
            OPS: (await call(human, 'GET', '/boards/OPS/activity?last=100')).body,
        },
        search: (await call(human, 'GET', '/search?q=kerberos')).body,
        archivedSearch: (await call(human, 'GET', '/search?q=old&archived=true')).body,
        config: (await call(human, 'GET', '/admin/config')).body,
    };
}

/** A ticket as a restore leaves it: without the run that held it. */
export function withoutRun(observed: any) {
    const copy = structuredClone(observed);
    const details = copy.tickets['DEV-1'].details;
    details.hold = null;
    details.pendingMove = null;
    details.takenAt = null;
    return copy;
}

/** The files of two exports that differ, by path. */
export async function differences(a: Uint8Array, b: Uint8Array): Promise<string[]> {
    const left = new Map((await entriesOf(a)).map((entry) => [entry.path, sha256(entry.bytes)]));
    const right = new Map((await entriesOf(b)).map((entry) => [entry.path, sha256(entry.bytes)]));
    return [...new Set([...left.keys(), ...right.keys()])].filter((path) => left.get(path) !== right.get(path)).sort();
}

/**
 * Exports a populated server, imports it into an empty one, and checks the restored one shows the same, but
 * without the run that held DEV-1. Returns both, with the tokens of the first.
 */
export async function roundTrip(from: string, to: string) {
    const source = await harness(from, twoBoards());
    const tokens = await populate(source);
    const before = await observe(source);
    const exported = await source.exportTar();
    expect(exported.status).toBe(200);

    const target = await harness(to);
    const imported = await target.importTar(exported.bytes);
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    expect(imported.body).toMatchObject({ exportedBy: 'human', configs: 2, tokens: 3, tickets: 4, attachments: 3 });

    const after = await observe(target);
    expect(after).toEqual(withoutRun(before));

    return { source, target, tokens, exported: exported.bytes };
}
