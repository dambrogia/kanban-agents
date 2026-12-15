import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { onTestFinished } from 'vitest';
import { startTestServer, type TestServer } from '../src/testing.js';

/** A fresh copy of the example config, as JSON to change. */
export const exampleConfig = () => JSON.parse(
    fs.readFileSync(new URL('../../core/example.config.json', import.meta.url), 'utf8')
);

export type Reply = { status: number; body: any };

/** Calls the server with a token. JSON in and out, or raw bytes with bytes. */
export function caller(server: TestServer) {
    return async (token: string | undefined, method: string, path: string, body?: unknown, { bytes }: { bytes?: Uint8Array } = {}): Promise<Reply> => {
        const headers: Record<string, string> = {};

        if (token !== undefined) {
            headers.Authorization = `Bearer ${token}`;
        }

        let payload: string | Uint8Array | undefined;

        if (bytes !== undefined) {
            headers['Content-Type'] = 'application/octet-stream';
            payload = bytes;
        } else if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
            payload = JSON.stringify(body);
        }

        const response = await fetch(`${server.url}${path}`, { method, headers, ...(payload === undefined ? {} : { body: payload as never }) });
        const text = await response.text();
        let parsed: unknown = text;

        try {
            parsed = JSON.parse(text);
        } catch {
            // markdown or an attachment
        }

        return { status: response.status, body: parsed };
    };
}

/** A test server with a config applied, closed after the test. */
export async function server(change: (config: any) => void = () => {}, { env }: { env?: NodeJS.ProcessEnv } = {}) {
    const config = exampleConfig();
    change(config);
    const started = await startTestServer(config, env === undefined ? {} : { env });
    onTestFinished(() => started.close());

    return { server: started, config, call: caller(started) };
}

const serverBin = fileURLToPath(new URL('../dist/bin/kanban-server.js', import.meta.url));

/** URLs with a NUL in a ticket ID, an attachment name or a query parameter. */
export const NUL_PATHS = ['/tickets/DEV-1%00', '/tickets/DEV-1/attachments/a%00b', '/search?q=login%00x', '/boards/development/columns%00'];

/** Runs kanban-server serve, and resolves with its exit code and stderr once it exits. Fails if it is still running after 20 s. */
export function serveUntilExit(env: NodeJS.ProcessEnv): Promise<{ code: number | null; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [serverBin, 'serve'], { env: { ...env, KANBAN_LISTEN: '127.0.0.1:0' }, stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`kanban-server didn't exit: ${stderr}`));
        }, 20_000);

        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.once('exit', (code) => {
            clearTimeout(timer);
            resolve({ code, stderr });
        });
    });
}
