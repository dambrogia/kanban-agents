import {
    ApiError, clientSettings, KanbanClient, type BoardInfo, type RunOutcomeName, type RunStartInput, type RunUsageInput, type StatusInfo, type TicketDetails, type TicketSummary,
} from '@kanban-agents/client';
import type { Config } from '#src/config';
import { KanbanError } from '#src/errors';

export type { BoardInfo, StatusInfo };
/** A ticket as the server shows it, with its blockers, edges and log. */
export type Ticket = TicketDetails;

/** The kanban server: the config's url, then KANBAN_URL, then "url" in ~/.config/kanban/client.json. */
export function serverUrl(config: Config): string {
    return config.url ?? clientSettings().url;
}

/** The dispatcher's own settings, with the config's url first. */
function dispatcherSettings(config: Config) {
    return clientSettings({ ...process.env, ...(config.url === undefined ? {} : { KANBAN_URL: config.url }) });
}

/** Who holds a ticket during a run: the dispatcher's token name and the run, so recovery tells its own holds apart. */
export const holder = (tokenName: string, run: string) => `${tokenName}:${run}`;

/**
 * The kanban server, with the dispatcher's own token: KANBAN_TOKEN, or "token" in ~/.config/kanban/client.json.
 * Every failure is a KanbanError with the CLI's exit code, and code 1 with unreachable set if the server can't be reached.
 */
export class Kanban {
    private readonly client: KanbanClient;
    /** Who this token is, asked once: one Kanban lives for one tick or one run. */
    private me: Promise<{ name: string; boards: string[] | null }> | undefined;
    private known: Promise<BoardInfo[]> | undefined;

    constructor(config: Config) {
        this.client = new KanbanClient(dispatcherSettings(config));
    }

    private caller() {
        this.me ??= this.call(() => this.client.whoami()).then(({ name, boards }) => ({ name, boards: boards ?? null }));
        this.me.catch(() => {
            this.me = undefined;
        });
        return this.me;
    }

    private boardList() {
        this.known ??= this.call(() => this.client.boards());
        this.known.catch(() => {
            this.known = undefined;
        });
        return this.known;
    }

    /** The name of this token, which the log shows as the author of everything the dispatcher does. */
    async whoami(): Promise<string> {
        return (await this.caller()).name;
    }

    /**
     * The boards of these that this token may not change tickets on, by ID or prefix as given. None when the token
     * isn't limited to boards. Asks the server once, however many groups are checked.
     */
    async outOfScope(boards: string[]): Promise<string[]> {
        const allowed = (await this.caller()).boards;

        if (allowed === null) {
            return [];
        }

        const known = await this.boardList();
        const id = (board: string) => known.find((found) => found.id === board || found.prefix === board)?.id ?? board;
        return boards.filter((board) => ! allowed.includes(id(board)));
    }

    pop(boards: string[], maxTaken: number): Promise<TicketSummary | null> {
        return this.call(() => this.client.dispatch.pop({ boards, maxTaken }));
    }

    /** The board a ticket is on, going by its prefix. */
    async boardOf(ticket: string): Promise<BoardInfo> {
        const prefix = ticket.slice(0, ticket.lastIndexOf('-'));
        const board = (await this.call(() => this.client.boards())).find((found) => found.prefix === prefix);

        if (board === undefined) {
            throw new KanbanError(`No board with prefix ${prefix}`, 3);
        }

        return board;
    }

    statuses(board: string): Promise<StatusInfo[]> {
        return this.call(() => this.client.statuses(board));
    }

    view(id: string): Promise<Ticket> {
        return this.call(() => this.client.ticket(id));
    }

    async assign(id: string, assignees: string[]): Promise<void> {
        await this.call(() => this.client.dispatch.assign(id, assignees));
    }

    async release(id: string): Promise<void> {
        await this.call(() => this.client.dispatch.release(id));
    }

    /** run is what the server records about the run, such as its agent. The server makes its row, here or without it. */
    async hold(id: string, by: string, run?: RunStartInput): Promise<void> {
        await this.call(() => this.client.dispatch.hold(id, by, run));
    }

    /** Applies the agent's move. Throws a KanbanError with code 2 if it no longer fits. Revokes the run's agent tokens. */
    async commit(id: string, usage?: RunUsageInput): Promise<void> {
        await this.call(() => this.client.dispatch.commit(id, usage));
    }

    /** Discards the agent's move and releases the ticket. Revokes the run's agent tokens. */
    async abort(id: string, reason: string, outcome: RunOutcomeName, usage?: RunUsageInput): Promise<void> {
        await this.call(() => this.client.dispatch.abort(id, reason, { outcome, usage }));
    }

    async heartbeat(id: string): Promise<void> {
        await this.call(() => this.client.dispatch.heartbeat(id));
    }

    async delay(id: string, minutes: number): Promise<void> {
        await this.call(() => this.client.dispatch.delay(id, Math.ceil(minutes)));
    }

    async block(id: string, by: { ticket?: string; reason?: string }): Promise<void> {
        await this.call(() => this.client.dispatch.block(id, by));
    }

    /** A token for the agent of this run, which the server revokes when the run commits or aborts. Returns its secret. */
    async agentToken(id: string, agent: string, minutes: number): Promise<string> {
        return (await this.call(() => this.client.dispatch.agentToken({ ticket: id, name: agent, minutes }))).token;
    }

    /** Tells people about something, through the server's notification sinks. */
    async event(body: { level: 'info' | 'action' | 'warn' | 'error' | 'critical'; message: string; ticket?: string }): Promise<void> {
        await this.call(() => this.client.dispatch.event(body));
    }

    create(board: string, ticket: { title: string; priority: number; status: string; content: string; tags?: Record<string, string> }): Promise<TicketSummary> {
        return this.call(() => this.client.createTicket({ board, ...ticket }));
    }

    private async call<T>(fn: () => Promise<T>): Promise<T> {
        try {
            return await fn();
        } catch (error) {
            if (error instanceof ApiError) {
                // a server error isn't the run's fault either: back off as if it were down
                const unreachable = (error.status === 0 && error.error === 'ConnectionError') || error.status >= 500;
                throw new KanbanError(error.message, error.code, unreachable, error.status);
            }

            throw error;
        }
    }
}
