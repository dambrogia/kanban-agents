import { spawnSync } from 'node:child_process';
import { userInfo } from 'node:os';
import { ApiError, clientSettings } from '@kanban-agents/client';
import type { Config } from '#src/config';
import { KanbanError } from '#src/errors';

/** What the kanban CLI prints for a ticket. Only the fields the dispatcher uses. */
export type Ticket = {
    id: string;
    title: string;
    status: string;
    column: string;
    priority: number;
    takenAt: string | null;
    /** Out of the queue until then. */
    waitUntil: string | null;
    hold: { by: string; at: string } | null;
    /** The agent's move, recorded while the dispatcher holds the ticket. */
    pendingMove: { to: string } | null;
    blocked: boolean;
    /** What the ticket waits on: another ticket, or, without one, a person. */
    blockedBy: { ticket?: string; reason?: string; at: string; blocking: boolean }[];
    assignees: string[];
    /** The ticket's markdown file. kanban doesn't print it while tickets live in the database. */
    path?: string;
};

/** What the kanban CLI prints for a board. */
export type BoardInfo = { id: string; prefix: string; workflow: string | null };

/** What the kanban CLI prints for a status. */
export type StatusInfo = { id: string; queued: boolean };

export const AUTHOR = 'kanban-dispatch';

/** Who holds a ticket during a run, so recovery can tell its own holds from anyone else's, and the log shows which user ran it. */
export const holder = (run: string) => `${AUTHOR}:${userInfo().username}:${run}`;

/** The kanban server: the config's url, then KANBAN_URL, then "url" in ~/.config/kanban/client.json. */
export function serverUrl(config: Config): string {
    if (config.url !== undefined) {
        return config.url;
    }

    try {
        return clientSettings().url;
    } catch (error) {
        throw new KanbanError(error instanceof Error ? error.message : String(error), error instanceof ApiError ? error.code : 4);
    }
}

/**
 * Calls the kanban CLI that the product installed, through its JSON output and exit codes. It talks to the server
 * with the dispatcher's token: KANBAN_TOKEN, or ~/.config/kanban/client.json. Everything it does is logged under that
 * token's name.
 */
export class Kanban {
    constructor(private config: Config) {}

    pop(boards: string[], maxTaken: number): Ticket | null {
        return this.json(['dispatch', 'pop', ...boards, `--max-taken=${maxTaken}`]);
    }

    /** The board a ticket is on, going by its prefix. */
    boardOf(ticket: string): BoardInfo {
        const prefix = ticket.slice(0, ticket.lastIndexOf('-'));
        const board = this.json<BoardInfo[]>(['board', 'list']).find((board) => board.prefix === prefix);

        if (board === undefined) {
            throw new KanbanError(`No board with prefix ${prefix}`, 3);
        }

        return board;
    }

    statuses(board: string): StatusInfo[] {
        return this.json(['board', 'statuses', board]);
    }

    assign(id: string, assignees: string[]): void {
        this.json(['dispatch', 'assign', id, assignees.join(',')]);
    }

    view(id: string): Ticket {
        return this.json(['ticket', 'view', id]);
    }

    release(id: string): void {
        this.json(['dispatch', 'release', id]);
    }

    hold(id: string, by: string): void {
        this.json(['dispatch', 'hold', id, '--by', by]);
    }

    /** Applies the agent's move. Throws a KanbanError with code 2 if it no longer fits. Revokes the run's agent tokens. */
    commit(id: string): void {
        this.json(['dispatch', 'commit', id]);
    }

    /** Discards the agent's move and releases the ticket. Revokes the run's agent tokens. */
    abort(id: string, reason: string): void {
        this.json(['dispatch', 'abort', id, `--reason=${reason}`]);
    }

    heartbeat(id: string): void {
        this.json(['dispatch', 'heartbeat', id]);
    }

    delay(id: string, minutes: number): void {
        this.json(['dispatch', 'delay', id, String(Math.ceil(minutes))]);
    }

    block(id: string, by: { ticket?: string; reason?: string }): void {
        this.json(['dispatch', 'block', id, ...(by.ticket ? [`--by=${by.ticket}`] : []), ...(by.reason ? [`--reason=${by.reason}`] : [])]);
    }

    /** A token for the agent of this run, which the server revokes when the run commits or aborts. Returns its secret. */
    agentToken(id: string, run: string, agent: string, minutes: number): string {
        return this.json<{ token: string }>(['dispatch', 'agent-token', id, '--run', run, '--name', agent, `--minutes=${minutes}`]).token;
    }

    create(board: string, ticket: { title: string; priority: number; status: string; content: string; tags?: Record<string, string> }): Ticket {
        const tags = Object.entries(ticket.tags ?? {}).map(([name, value]) => `--tag=${name}:${value}`);

        return this.json([
            'ticket', 'new', board, '--title', ticket.title, `--priority=${ticket.priority}`, `--status=${ticket.status}`,
            ...tags, '--file', '-',
        ], ticket.content);
    }

    private json<T>(args: string[], input = ''): T {
        const result = spawnSync(process.env.KANBAN_BIN ?? 'kanban', args, {
            encoding: 'utf8',
            input,
            env: { ...process.env, ...(this.config.url === undefined ? {} : { KANBAN_URL: this.config.url }) },
        });

        if (result.error) {
            throw new KanbanError(`Could not run kanban: ${result.error.message}`, 1);
        }

        if (result.status !== 0) {
            throw new KanbanError(`kanban ${args.slice(0, 3).join(' ')}: ${result.stderr.trim()}`, result.status ?? 1);
        }

        return JSON.parse(result.stdout) as T;
    }
}
