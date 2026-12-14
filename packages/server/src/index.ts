import type { AddressInfo } from 'node:net';
import { createAdaptorServer } from '@hono/node-server';
import type { Storage } from '@kanban-agents/core';
import { createApp, openApiInfo } from './app.js';

export { createApp, openApiInfo, type App } from './app.js';
export { createToken, hashSecret, type Caller } from './auth.js';
export { toHttp, type ErrorBody } from './errors.js';
export type {
    ActivityInfo, ArchivedInfo, AttachmentInfo, BlockedInfo, BoardInfo, CallerInfo, ColumnInfo, ConfigVersionInfo, HealthInfo, LogEntryInfo,
    NewTokenInfo, SearchResultInfo, StaleInfo, StatusInfo, TicketDetails, TicketSummary, TokenInfo,
} from './schemas.js';

export type RunningServer = {
    /** http://host:port, or unix:<path>. */
    url: string;
    close(): Promise<void>;
};

/** Listens on host:port (port 0 picks a free one), or on unix:<path>. */
export async function startServer(storage: Storage, listen = '127.0.0.1:7420'): Promise<RunningServer> {
    const { app } = createApp(storage);
    const server = createAdaptorServer({ fetch: app.fetch });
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

    return {
        url,
        close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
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
