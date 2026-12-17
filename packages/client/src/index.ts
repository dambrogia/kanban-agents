import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { RUN_OUTCOME_VALUES } from '@kanban-agents/api';
import type {
    ActivityInfo, ArchivedInfo, AttachedInfo, AttachmentInfo, BlockedInfo, BoardInfo, CallerInfo, ColumnInfo, ConfigVersionInfo, DetachedInfo,
    ErrorBody, HealthInfo, ImportedInfo, LogEntryInfo, NewTokenInfo, OutboxEntryInfo, RunDetailsInfo, RunInfo, SearchResultInfo, StaleInfo, StatusInfo, TicketDetails, TicketSummary, TokenInfo,
} from '@kanban-agents/api';

export type {
    ActivityInfo, ArchivedInfo, AttachedInfo, AttachmentInfo, BlockedInfo, BoardInfo, CallerInfo, ColumnInfo, ConfigVersionInfo, DetachedInfo,
    ErrorBody, HealthInfo, ImportedInfo, LogEntryInfo, NewTokenInfo, OutboxEntryInfo, RunDetailsInfo, RunInfo, SearchResultInfo, StaleInfo, StatusInfo, TicketDetails, TicketSummary, TokenInfo,
};

/** What a run used, as the agent's result says. Every field may be missing, because a run may end without a result. */
export type RunUsageInput = {
    agentMs?: number | undefined;
    apiMs?: number | undefined;
    turns?: number | undefined;
    sessionId?: string | undefined;
    tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined;
    costUsd?: number | undefined;
    models?: { model: string; input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number }[] | undefined;
};

/** What a hold says about its run. Without an id, the server makes one. */
export type RunStartInput = { id: string; agent?: string | undefined; model?: string | undefined; attempt?: number | undefined };

export type RunOutcomeName = (typeof RUN_OUTCOME_VALUES)[number];

export type RunQuery = {
    board?: string | undefined;
    ticket?: string | undefined;
    status?: string | undefined;
    outcome?: RunOutcomeName | undefined;
    since?: string | undefined;
    until?: string | undefined;
    open?: boolean | undefined;
    /** A run ID: only runs after it. */
    after?: string | undefined;
    limit?: number | undefined;
};

export type TicketCreate = {
    board: string;
    title: string;
    priority: number;
    status?: string | undefined;
    tags?: Record<string, string> | undefined;
    assignees?: string[] | undefined;
    delayMinutes?: number | undefined;
    content?: string | undefined;
};

export type TicketUpdate = {
    title?: string | undefined;
    priority?: number | undefined;
    assignees?: string[] | undefined;
    delayMinutes?: number | undefined;
    content?: string | undefined;
};

export type MoveRequest = {
    to: string;
    from?: string | undefined;
    assignees?: string[] | undefined;
    take?: boolean | undefined;
    delayMinutes?: number | undefined;
    comment?: string | undefined;
};

/** A failed call. code is the exit code the kanban CLI uses for it. */
export class ApiError extends Error {
    override name = 'ApiError';
    readonly code: number;
    readonly error: string;

    constructor(public readonly status: number, body: ErrorBody) {
        super(body.message);
        this.code = body.code;
        this.error = body.error;
    }
}

export type ClientSettings = {
    url: string;
    token: string;
    /** How long a call may take before it fails as if the server can't be reached. Default 60 s. */
    timeoutMs?: number | undefined;
};

/**
 * KANBAN_URL and KANBAN_TOKEN, then ~/.config/kanban/client.json with { "url", "token" }. Each variable wins
 * over the file on its own. Throws an ApiError with code 4 when either is missing.
 */
export function clientSettings(env: NodeJS.ProcessEnv = process.env): ClientSettings {
    const file = join(env.HOME ?? homedir(), '.config/kanban/client.json');
    let saved: Partial<ClientSettings> = {};

    // set but empty means no token on purpose, such as for a hook: never fall back to the file, which may be someone else's
    if (env.KANBAN_TOKEN === '') {
        throw new ApiError(0, { error: 'ConfigError', message: 'KANBAN_TOKEN is empty, so there is no token to call the kanban server with', code: 4 });
    }

    if (env.KANBAN_URL === undefined || env.KANBAN_TOKEN === undefined) {
        try {
            saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (error) {
            if (! (error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
                throw new ApiError(0, { error: 'ConfigError', message: `Could not read ${file}: ${error instanceof Error ? error.message : error}`, code: 4 });
            }
        }
    }

    const url = env.KANBAN_URL ?? saved.url;
    const token = env.KANBAN_TOKEN ?? saved.token;

    if (url === undefined || token === undefined) {
        throw new ApiError(0, { error: 'ConfigError', message: `Set KANBAN_URL and KANBAN_TOKEN, or "url" and "token" in ${file}`, code: 4 });
    }

    const timeout = env.KANBAN_TIMEOUT_MS === undefined ? undefined : Number(env.KANBAN_TIMEOUT_MS);

    return { url, token, ...(timeout !== undefined && timeout > 0 ? { timeoutMs: timeout } : {}) };
}

type Query = Record<string, string | number | boolean | undefined>;
type Request = { query?: Query; json?: unknown; bytes?: Uint8Array; stream?: ReadableStream<Uint8Array>; ifVersion?: number | undefined };
type As = 'json' | 'text' | 'bytes' | 'versioned-text' | 'versioned-bytes' | 'stream';
/** For If-Match: fail with 409 unless the ticket is still at this version. */
type Versioned = { ifVersion?: number | undefined };

const DEFAULT_TIMEOUT_MS = 60_000;

const path = (template: TemplateStringsArray, ...parts: string[]) =>
    template.reduce((result, piece, index) => result + piece + (index < parts.length ? encodeURIComponent(parts[index]!) : ''), '');

/** The kanban API. Every method throws an ApiError when the call fails. */
export class KanbanClient {
    private readonly base: string;

    constructor(private readonly settings: ClientSettings) {
        this.base = settings.url.replace(/\/$/, '');
    }

    whoami = () => this.get<CallerInfo>('/whoami');

    /** Sizes in bytes. */
    limits = () => this.get<{ ticketBytes: number; attachmentBytes: number; ticketAttachmentBytes: number }>('/limits');
    boards = () => this.get<BoardInfo[]>('/boards');
    board = (board: string) => this.get<BoardInfo>(path`/boards/${board}`);
    statuses = (board: string, column?: string) => this.get<StatusInfo[]>(path`/boards/${board}/statuses`, { column });
    columns = (board: string, tags?: Record<string, string>) => this.get<ColumnInfo[]>(path`/boards/${board}/columns`, {
        tags: tags && Object.entries(tags).map(([name, value]) => `${name}:${value}`).join(','),
    });
    activity = (board: string, query: { last?: number | undefined; minutes?: number | undefined } = {}) =>
        this.get<ActivityInfo[]>(path`/boards/${board}/activity`, query);
    health = (board: string, query: { minutes?: number | undefined; minPulled?: number | undefined; minTaken?: number | undefined } = {}) =>
        this.get<HealthInfo>(path`/boards/${board}/health`, query);
    blocked = (board: string) => this.get<BlockedInfo[]>(path`/boards/${board}/blocked`);
    stale = (board: string) => this.get<StaleInfo[]>(path`/boards/${board}/stale`);
    peek = (boards: string[], { statuses, count }: { statuses?: string[] | undefined; count?: number | undefined } = {}) =>
        this.get<TicketSummary[]>('/peek', { boards: boards.join(','), statuses: statuses?.join(','), count });
    search = (q: string, { boards, archived, limit }: { boards?: string[] | undefined; archived?: boolean | undefined; limit?: number | undefined } = {}) =>
        this.get<SearchResultInfo>('/search', { q, boards: boards?.join(','), archived, limit });

    ticket = (id: string) => this.get<TicketDetails>(path`/tickets/${id}`);
    content = (id: string) => this.send<string>('GET', path`/tickets/${id}/content`, {}, 'text');
    /** The markdown with the ticket's version, for If-Match on the next write. */
    contentWithVersion = (id: string) => this.send<{ content: string; version: number }>('GET', path`/tickets/${id}/content`, {}, 'versioned-text');
    log = (id: string) => this.get<LogEntryInfo[]>(path`/tickets/${id}/log`);
    attachments = (id: string) => this.get<AttachmentInfo[]>(path`/tickets/${id}/attachments`);
    attachment = (id: string, name: string) => this.send<Uint8Array>('GET', path`/tickets/${id}/attachments/${name}`, {}, 'bytes');
    /** The attachment with the ticket's version, for If-Match on the next write. */
    attachmentWithVersion = (id: string, name: string) =>
        this.send<{ bytes: Uint8Array; version: number }>('GET', path`/tickets/${id}/attachments/${name}`, {}, 'versioned-bytes');

    createTicket = (body: TicketCreate) => this.send<TicketSummary>('POST', '/tickets', { json: body });
    comment = (id: string, comment: string) => this.send<TicketSummary>('POST', path`/tickets/${id}/comments`, { json: { comment } });
    update = (id: string, body: TicketUpdate, { ifVersion }: Versioned = {}) => this.send<TicketSummary>('PATCH', path`/tickets/${id}`, { json: body, ifVersion });
    addTag = (id: string, name: string, value: string, overwrite = false) =>
        this.send<TicketSummary>('PUT', path`/tickets/${id}/tags/${name}`, { json: { value, overwrite } });
    removeTag = (id: string, name: string) => this.send<TicketSummary>('DELETE', path`/tickets/${id}/tags/${name}`);
    attach = (id: string, name: string, bytes: Uint8Array, { ifVersion }: Versioned = {}) =>
        this.send<AttachedInfo>('PUT', path`/tickets/${id}/attachments/${name}`, { bytes, ifVersion });
    detach = (id: string, name: string, { ifVersion }: Versioned = {}) =>
        this.send<DetachedInfo>('DELETE', path`/tickets/${id}/attachments/${name}`, { ifVersion });
    move = (id: string, body: MoveRequest) => this.send<TicketSummary>('POST', path`/tickets/${id}/move`, { json: body });
    block = (id: string, by: { ticket?: string | undefined; reason?: string | undefined }) =>
        this.send<TicketSummary>('POST', path`/tickets/${id}/block`, { json: by });
    unblock = (id: string, ticket?: string) => this.send<TicketSummary>('POST', path`/tickets/${id}/unblock`, { json: { ticket } });

    /** For dispatchers, and the owner. */
    readonly dispatch = {
        pop: (body: { boards: string[]; statuses?: string[] | undefined; maxTaken?: number | undefined }) =>
            this.send<TicketSummary | null>('POST', '/dispatch/pop', { json: body }),
        hold: (id: string, by: string, run?: RunStartInput) => this.action(id, 'hold', { by, run }),
        heartbeat: (id: string) => this.action(id, 'heartbeat'),
        commit: (id: string, usage?: RunUsageInput) => this.action(id, 'commit', { usage }),
        abort: (id: string, reason: string, { outcome, usage }: { outcome?: RunOutcomeName | undefined; usage?: RunUsageInput | undefined } = {}) =>
            this.action(id, 'abort', { reason, outcome, usage }),
        release: (id: string) => this.action(id, 'release'),
        delay: (id: string, minutes: number) => this.action(id, 'delay', { minutes }),
        assign: (id: string, assignees: string[]) => this.action(id, 'assign', { assignees }),
        block: (id: string, by: { ticket?: string | undefined; reason?: string | undefined }) => this.action(id, 'block', by),
        agentToken: (body: { ticket: string; name: string; minutes: number }) =>
            this.send<NewTokenInfo>('POST', '/dispatch/agent-tokens', { json: body }),
        revokeAgentToken: (tokenId: string) => this.send<{ revoked: boolean }>('DELETE', path`/dispatch/agent-tokens/${tokenId}`),
        /** Tells people about something, through the server's notification sinks. */
        event: (body: { level: 'info' | 'action' | 'warn' | 'error' | 'critical'; message: string; ticket?: string | undefined; key?: string | undefined }) =>
            this.send<{ added: boolean }>('POST', '/dispatch/events', { json: body }),
    };

    /** For the owner. */
    readonly runs = {
        list: (query: RunQuery = {}) => this.get<RunInfo[]>('/runs', query),
        get: (id: string) => this.get<RunDetailsInfo>(path`/runs/${id}`),
    };

    /** For the owner. */
    readonly admin = {
        config: () => this.get<ConfigVersionInfo | null>('/admin/config'),
        applyConfig: (config: unknown) => this.send<ConfigVersionInfo>('POST', '/admin/config', { json: config }),
        tokens: () => this.get<TokenInfo[]>('/admin/tokens'),
        outbox: (limit?: number) => this.get<OutboxEntryInfo[]>('/admin/outbox', { limit }),
        createToken: (body: { name: string; role: 'human' | 'dispatcher'; days?: number | undefined; boards?: string[] | undefined }) =>
            this.send<NewTokenInfo>('POST', '/admin/tokens', { json: body }),
        revokeToken: (tokenId: string) => this.send<{ revoked: boolean }>('DELETE', path`/admin/tokens/${tokenId}`),
        archive: (body: { boards?: string[] | undefined; days: number }) =>
            this.send<ArchivedInfo[]>('POST', '/admin/archive', { json: body }),
        /** The whole server as a tar, as it is read. Without the client's timeout, as an export can take long. */
        export: () => this.send<ReadableStream<Uint8Array>>('GET', '/admin/export', {}, 'stream'),
        /** Restores an export, as a tar, into an empty server. Without the client's timeout, as an import can take long. */
        import: (tar: ReadableStream<Uint8Array>) => this.send<ImportedInfo>('POST', '/admin/import', { stream: tar }),
    };

    private action(id: string, name: string, json: object = {}) {
        return this.send<TicketSummary>('POST', `${path`/dispatch/tickets/${id}`}/${name}`, { json });
    }

    private get<T>(url: string, query?: Query) {
        return this.send<T>('GET', url, query === undefined ? {} : { query });
    }

    /** The response, or an ApiError with the server's error, or code 1 if the server can't be reached. */
    private async send<T>(method: string, url: string, { query, json, bytes, stream, ifVersion }: Request = {}, as: As = 'json'): Promise<T> {
        const search = new URLSearchParams();

        for (const [name, value] of Object.entries(query ?? {})) {
            if (value !== undefined) {
                search.set(name, String(value));
            }
        }

        const headers: Record<string, string> = { Authorization: `Bearer ${this.settings.token}` };

        if (ifVersion !== undefined) {
            headers['If-Match'] = `"${ifVersion}"`;
        }

        let body: RequestInit['body'];

        if (json !== undefined) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(json);
        } else if (bytes !== undefined) {
            headers['Content-Type'] = 'application/octet-stream';
            body = bytes as RequestInit['body'];
        } else if (stream !== undefined) {
            headers['Content-Type'] = 'application/x-tar';
            body = stream as RequestInit['body'];
        }

        // a stream may take as long as it is large
        const timed = stream === undefined && as !== 'stream';

        const target = `${this.base}${url}${search.size > 0 ? `?${search}` : ''}`;
        let response: Response;

        try {
            const signal = timed ? AbortSignal.timeout(this.settings.timeoutMs ?? DEFAULT_TIMEOUT_MS) : undefined;
            response = await fetch(target, {
                method,
                headers,
                ...(signal === undefined ? {} : { signal }),
                ...(body === undefined ? {} : { body }),
                // needed to send a stream
                ...(stream === undefined ? {} : { duplex: 'half' }),
            } as RequestInit);
        } catch (error) {
            const reason = error instanceof Error && error.name === 'TimeoutError'
                ? `no answer within ${this.settings.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms`
                : error instanceof Error ? (error.cause as Error | undefined)?.message ?? error.message : String(error);
            throw new ApiError(0, { error: 'ConnectionError', message: `Could not reach the kanban server at ${this.settings.url}: ${reason}`, code: 1 });
        }

        if (! response.ok) {
            const text = await response.text();
            let parsed: Partial<ErrorBody> = {};

            try {
                parsed = JSON.parse(text);
            } catch {
                // not one of ours, such as a proxy's error page
            }

            throw new ApiError(response.status, {
                error: parsed.error ?? 'Error',
                message: parsed.message ?? `${response.status} ${response.statusText}: ${text.slice(0, 200)}`,
                code: parsed.code ?? 1,
            });
        }

        const version = Number(response.headers.get('ETag')?.replace(/"/g, ''));

        if (as === 'stream') {
            return response.body as T;
        }

        if (as === 'text') {
            return await response.text() as T;
        }

        if (as === 'versioned-text') {
            return { content: await response.text(), version } as T;
        }

        if (as === 'bytes') {
            return new Uint8Array(await response.arrayBuffer()) as T;
        }

        if (as === 'versioned-bytes') {
            return { bytes: new Uint8Array(await response.arrayBuffer()), version } as T;
        }

        return await response.json() as T;
    }
}

export {
    ARCHIVE_FORMAT, RUN_OUTCOME_VALUES, ArchiveError, checkArchivePath, MANIFEST, parseManifest, readTar, sha256, writeTar,
    type ArchiveEntry, type ArchiveFile, type ArchiveManifest,
} from '@kanban-agents/api';
