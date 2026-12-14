import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
    ActivityInfo, ArchivedInfo, AttachmentInfo, BlockedInfo, BoardInfo, CallerInfo, ColumnInfo, ConfigVersionInfo, ErrorBody, HealthInfo,
    LogEntryInfo, NewTokenInfo, SearchResultInfo, StaleInfo, StatusInfo, TicketDetails, TicketSummary, TokenInfo,
} from '@kanban-agents/server';

export type {
    ActivityInfo, ArchivedInfo, AttachmentInfo, BlockedInfo, BoardInfo, CallerInfo, ColumnInfo, ConfigVersionInfo, ErrorBody, HealthInfo,
    LogEntryInfo, NewTokenInfo, SearchResultInfo, StaleInfo, StatusInfo, TicketDetails, TicketSummary, TokenInfo,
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

export type ClientSettings = { url: string; token: string };

/**
 * KANBAN_URL and KANBAN_TOKEN, then ~/.config/kanban/client.json with { "url", "token" }. Each variable wins
 * over the file on its own. Throws an ApiError with code 4 when either is missing.
 */
export function clientSettings(env: NodeJS.ProcessEnv = process.env): ClientSettings {
    const file = join(env.HOME ?? homedir(), '.config/kanban/client.json');
    let saved: Partial<ClientSettings> = {};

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

    return { url, token };
}

type Query = Record<string, string | number | boolean | undefined>;
type Request = { query?: Query; json?: unknown; bytes?: Uint8Array };
type As = 'json' | 'text' | 'bytes';

const path = (template: TemplateStringsArray, ...parts: string[]) =>
    template.reduce((result, piece, index) => result + piece + (index < parts.length ? encodeURIComponent(parts[index]!) : ''), '');

/** The kanban API. Every method throws an ApiError when the call fails. */
export class KanbanClient {
    private readonly base: string;

    constructor(private readonly settings: ClientSettings) {
        this.base = settings.url.replace(/\/$/, '');
    }

    whoami = () => this.get<CallerInfo>('/whoami');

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
    log = (id: string) => this.get<LogEntryInfo[]>(path`/tickets/${id}/log`);
    attachments = (id: string) => this.get<AttachmentInfo[]>(path`/tickets/${id}/attachments`);
    attachment = (id: string, name: string) => this.send<Uint8Array>('GET', path`/tickets/${id}/attachments/${name}`, {}, 'bytes');

    createTicket = (body: TicketCreate) => this.send<TicketSummary>('POST', '/tickets', { json: body });
    comment = (id: string, comment: string) => this.send<TicketSummary>('POST', path`/tickets/${id}/comments`, { json: { comment } });
    update = (id: string, body: TicketUpdate) => this.send<TicketSummary>('PATCH', path`/tickets/${id}`, { json: body });
    addTag = (id: string, name: string, value: string, overwrite = false) =>
        this.send<TicketSummary>('PUT', path`/tickets/${id}/tags/${name}`, { json: { value, overwrite } });
    removeTag = (id: string, name: string) => this.send<TicketSummary>('DELETE', path`/tickets/${id}/tags/${name}`);
    attach = (id: string, name: string, bytes: Uint8Array) => this.send<AttachmentInfo>('PUT', path`/tickets/${id}/attachments/${name}`, { bytes });
    detach = (id: string, name: string) => this.send<AttachmentInfo[]>('DELETE', path`/tickets/${id}/attachments/${name}`);
    move = (id: string, body: MoveRequest) => this.send<TicketSummary>('POST', path`/tickets/${id}/move`, { json: body });
    block = (id: string, by: { ticket?: string | undefined; reason?: string | undefined }) =>
        this.send<TicketSummary>('POST', path`/tickets/${id}/block`, { json: by });
    unblock = (id: string, ticket?: string) => this.send<TicketSummary>('POST', path`/tickets/${id}/unblock`, { json: { ticket } });

    /** For dispatchers, and the owner. */
    readonly dispatch = {
        pop: (body: { boards: string[]; statuses?: string[] | undefined; maxTaken?: number | undefined }) =>
            this.send<TicketSummary | null>('POST', '/dispatch/pop', { json: body }),
        hold: (id: string, by: string) => this.action(id, 'hold', { by }),
        heartbeat: (id: string) => this.action(id, 'heartbeat'),
        commit: (id: string) => this.action(id, 'commit'),
        abort: (id: string, reason: string) => this.action(id, 'abort', { reason }),
        release: (id: string) => this.action(id, 'release'),
        delay: (id: string, minutes: number) => this.action(id, 'delay', { minutes }),
        assign: (id: string, assignees: string[]) => this.action(id, 'assign', { assignees }),
        block: (id: string, by: { ticket?: string | undefined; reason?: string | undefined }) => this.action(id, 'block', by),
        agentToken: (body: { ticket: string; run: string; name: string; minutes: number }) =>
            this.send<NewTokenInfo>('POST', '/dispatch/agent-tokens', { json: body }),
        revokeAgentToken: (tokenId: string) => this.send<{ revoked: boolean }>('DELETE', path`/dispatch/agent-tokens/${tokenId}`),
    };

    /** For the owner. */
    readonly admin = {
        config: () => this.get<ConfigVersionInfo | null>('/admin/config'),
        applyConfig: (config: unknown) => this.send<ConfigVersionInfo>('POST', '/admin/config', { json: config }),
        tokens: () => this.get<TokenInfo[]>('/admin/tokens'),
        createToken: (body: { name: string; role: 'human' | 'dispatcher'; days?: number | undefined }) =>
            this.send<NewTokenInfo>('POST', '/admin/tokens', { json: body }),
        revokeToken: (tokenId: string) => this.send<{ revoked: boolean }>('DELETE', path`/admin/tokens/${tokenId}`),
        archive: (body: { boards?: string[] | undefined; days: number }) =>
            this.send<ArchivedInfo[]>('POST', '/admin/archive', { json: { days: body.days, boards: body.boards?.join(',') } }),
    };

    private action(id: string, name: string, json: object = {}) {
        return this.send<TicketSummary>('POST', `${path`/dispatch/tickets/${id}`}/${name}`, { json });
    }

    private get<T>(url: string, query?: Query) {
        return this.send<T>('GET', url, query === undefined ? {} : { query });
    }

    /** The response, or an ApiError with the server's error, or code 1 if the server can't be reached. */
    private async send<T>(method: string, url: string, { query, json, bytes }: Request = {}, as: As = 'json'): Promise<T> {
        const search = new URLSearchParams();

        for (const [name, value] of Object.entries(query ?? {})) {
            if (value !== undefined) {
                search.set(name, String(value));
            }
        }

        const headers: Record<string, string> = { Authorization: `Bearer ${this.settings.token}` };
        let body: RequestInit['body'];

        if (json !== undefined) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(json);
        } else if (bytes !== undefined) {
            headers['Content-Type'] = 'application/octet-stream';
            body = bytes as RequestInit['body'];
        }

        const target = `${this.base}${url}${search.size > 0 ? `?${search}` : ''}`;
        let response: Response;

        try {
            response = await fetch(target, { method, headers, ...(body === undefined ? {} : { body }) });
        } catch (error) {
            const reason = error instanceof Error ? (error.cause as Error | undefined)?.message ?? error.message : String(error);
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

        if (as === 'text') {
            return await response.text() as T;
        }

        if (as === 'bytes') {
            return new Uint8Array(await response.arrayBuffer()) as T;
        }

        return await response.json() as T;
    }
}
