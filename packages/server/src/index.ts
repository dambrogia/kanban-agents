import type { AddressInfo } from 'node:net';
import { createAdaptorServer } from '@hono/node-server';
import type { Storage } from '@kanban-agents/core';
import { createApp, openApiInfo } from './app.js';
import { Workers } from './workers.js';

export { createApp, openApiInfo, type App } from './app.js';
export { Workers } from './workers.js';
export { createToken, hashSecret, type Caller } from './auth.js';
export { toHttp, type ErrorBody } from './errors.js';

export type RunningServer = {
    /** http://host:port, or unix:<path>. */
    url: string;
    /** The background work: the outbox, stale tickets, silent dispatchers, archiving. run() does one pass now. */
    workers: Workers;
    close(): Promise<void>;
};

export type ServerOptions = {
    /** Seconds between two passes of the workers. 0 doesn't start them: call workers.run() yourself. */
    workerSeconds?: number | undefined;
    /** Where the sinks' secrets are read from. */
    env?: NodeJS.ProcessEnv | undefined;
};

/** Listens on host:port (port 0 picks a free one), or on unix:<path>. */
export async function startServer(storage: Storage, listen = '127.0.0.1:7420', { workerSeconds = 60, env }: ServerOptions = {}): Promise<RunningServer> {
    const { app, context } = createApp(storage);
    const workers = new Workers(context, env);
    const server = createAdaptorServer({ fetch: app.fetch }) as import('node:http').Server;
    // an import's body may take longer than node's 5 minutes; it is given up after a minute without data instead.
    // headersTimeout still limits how long headers take, and other bodies are limited in size
    server.requestTimeout = 0;
    const socket = listen.startsWith('unix:') ? listen.slice('unix:'.length) : undefined;
    const [host, port] = socket === undefined ? splitHostPort(listen) : [undefined, undefined];

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);

        if (socket !== undefined) {
            server.listen(socket, resolve);
        } else {
            server.listen(port, host, resolve);
        }
    });

    const address = server.address() as AddressInfo | string;
    const url = typeof address === 'string' ? `unix:${address}` : `http://${host}:${address.port}`;

    if (workerSeconds > 0) {
        workers.start(workerSeconds * 1000);
    }

    return {
        url,
        workers,
        close: async () => {
            await workers.stop();
            await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        },
    };
}

/** The OpenAPI document, for generating the client. */
export function spec(): unknown {
    const { app } = createApp(undefined as never);
    return app.getOpenAPI31Document(openApiInfo);
}

function splitHostPort(listen: string): [string, number] {
    const at = listen.lastIndexOf(':');

    return at === -1 ? ['127.0.0.1', Number(listen)] : [listen.slice(0, at), Number(listen.slice(at + 1))];
}
