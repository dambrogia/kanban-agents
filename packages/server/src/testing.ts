import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStorage } from '@kanban-agents/store';
import { createToken } from './auth.js';
import { startServer } from './index.js';

export type TestServer = {
    url: string;
    /** A human token, which can apply the config and create others. */
    human: string;
    /** A dispatcher token. */
    dispatcher: string;
    /** The folder with the database, removed by close. */
    dir: string;
    /** Applies a board config with the human token. */
    applyConfig(config: unknown): Promise<void>;
    /** One pass of the background work now: the outbox, stale tickets, silent dispatchers. A spawned server's own run every second: this waits for one. */
    runWorkers(now?: Date): Promise<void>;
    close(): Promise<void>;
};

/**
 * A server on a free port with a fresh sqlite file, for tests of the packages that call it. With database, a
 * postgres URL, it uses that database instead.
 */
export async function startTestServer(config?: unknown, { env, database }: { env?: NodeJS.ProcessEnv; database?: string } = {}): Promise<TestServer> {
    const dir = fs.mkdtempSync(join(process.env.KANBAN_TEST_DIR ?? tmpdir(), 'kanban-server-'));
    const storage = openStorage(database ?? join(dir, 'kanban.db'));
    // the workers only run when the test asks
    const running = await startServer(storage, '127.0.0.1:0', { workerSeconds: 0, env });
    const human = (await createToken(storage, { name: 'human', role: 'human' })).token;
    const dispatcher = (await createToken(storage, { name: 'dispatch-test', role: 'dispatcher' })).token;

    const applyConfig = async (value: unknown) => {
        const response = await fetch(`${running.url}/admin/config`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${human}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(value),
        });

        if (! response.ok) {
            throw new Error(`Applying the config failed: ${response.status} ${await response.text()}`);
        }
    };

    if (config !== undefined) {
        await applyConfig(config);
    }

    return {
        url: running.url,
        human,
        dispatcher,
        dir,
        applyConfig,
        runWorkers: (now) => running.workers.run(now),
        close: async () => {
            await running.close();
            await storage.close();
            fs.rmSync(dir, { recursive: true, force: true });
        },
    };
}

/** A test server in its own process, which can be stopped without losing its database. */
export type SpawnedTestServer = TestServer & {
    pid: number;
    /** Stops the process, and keeps the database, so a server started with { dir } carries on with it. */
    stop(): Promise<void>;
};

/**
 * The same, but in its own process: for tests that call the kanban CLI synchronously, which would block a
 * server in their own process. Tokens are created through kanban-server, as on a real host. With dir, it
 * uses the database there, such as one a stopped server left behind, and its earlier tokens still work. With
 * database, a postgres URL, it uses that database instead, which several servers can share.
 */
export async function spawnTestServer(config?: unknown, options: { dir?: string; env?: NodeJS.ProcessEnv; database?: string } = {}): Promise<SpawnedTestServer> {
    const dir = options.dir ?? fs.mkdtempSync(join(process.env.KANBAN_TEST_DIR ?? tmpdir(), 'kanban-server-'));
    const bin = fileURLToPath(new URL('../bin/kanban-server.js', import.meta.url));
    // the workers run every second, with the sinks' secrets from options.env
    const env = { ...process.env, KANBAN_WORKER_SECONDS: '1', ...options.env, KANBAN_DB_URL: options.database ?? `sqlite:${join(dir, 'kanban.db')}`, KANBAN_LISTEN: '127.0.0.1:0' };
    const token = (name: string, role: string) =>
        JSON.parse(execFileSync(process.execPath, [bin, 'token', 'create', name, '--role', role], { env, encoding: 'utf8' })).token as string;
    const human = token('human', 'human');
    const dispatcher = token('dispatch-test', 'dispatcher');

    const child = spawn(process.execPath, [bin, 'serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let exited = false;
    child.once('exit', () => { exited = true; });

    const url = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`kanban-server did not start within 15 s: ${output}`));
        }, 15_000);
        let output = '';
        child.stderr.on('data', (chunk) => {
            output += chunk;
            const found = /listening on (\S+)/.exec(output);

            if (found) {
                clearTimeout(timer);
                resolve(found[1]!);
            }
        });
        child.once('exit', (code) => reject(new Error(`kanban-server exited with ${code}: ${output}`)));
    });

    const stop = async () => {
        if (! exited) {
            const done = new Promise((resolve) => child.once('exit', resolve));
            child.kill();
            await done;
        }
    };

    const server: SpawnedTestServer = {
        url,
        pid: child.pid!,
        stop,
        human,
        dispatcher,
        dir,
        // its workers run every second by themselves: this waits until nothing in the outbox is due any more, up to 15 s
        runWorkers: async () => {
            const deadline = Date.now() + 15_000;

            for (;;) {
                await new Promise((resolve) => setTimeout(resolve, 500));
                const response = await fetch(`${url}/admin/outbox?limit=500`, { headers: { Authorization: `Bearer ${human}` } });
                const entries = response.ok ? await response.json() as { doneAt: string | null; attempts: number }[] : [];

                if (entries.every((entry) => entry.doneAt !== null || entry.attempts > 0) || Date.now() > deadline) {
                    return;
                }
            }
        },
        applyConfig: async (value) => {
            const response = await fetch(`${url}/admin/config`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${human}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(value),
            });

            if (! response.ok) {
                throw new Error(`Applying the config failed: ${response.status} ${await response.text()}`);
            }
        },
        close: async () => {
            await stop();
            fs.rmSync(dir, { recursive: true, force: true });
        },
    };

    if (config !== undefined) {
        await server.applyConfig(config);
    }

    return server;
}
