import * as fs from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Config } from '#src/config';
import { ConfigError } from '#src/errors';
import type { BoardInfo, Ticket } from '#src/kanban';

/** How a status is run, from <promptsDir>/<workflow>/statuses.json. */
const settings = z.record(z.string(), z.strictObject({
    /** Runs as this agent from .claude/agents, and is assigned tickets that move to the status. */
    agent: z.string().regex(/^[a-z][a-z0-9-]*$/, 'must be lowercase letters, digits and dashes').optional(),
    model: z.string().min(1).optional(),
    maxTurns: z.int().positive().optional(),
    timeoutMinutes: z.number().positive().optional(),
}));

export type StatusSettings = z.infer<typeof settings>[string];

export type Prompt = StatusSettings & {
    file: string;
    text: string;
};

/** Where the prompt for the ticket's status is: <promptsDir>/<workflow, or board ID>/<column>/<status>.md. */
export function promptPath(config: Config, board: BoardInfo, ticket: Ticket): string {
    return join(config.promptsDir, board.workflow ?? board.id, ticket.column, `${ticket.status}.md`);
}

/** The prompt for the ticket's status, with how to run it. Undefined if there is no prompt. */
export function promptFor(config: Config, board: BoardInfo, ticket: Ticket): Prompt | undefined {
    const file = promptPath(config, board, ticket);

    if (! fs.existsSync(file)) {
        return undefined;
    }

    return { ...statusSettings(config, board, ticket.status), file, text: fs.readFileSync(file, 'utf8') };
}

/** The settings of a status. Empty when the workflow has no statuses.json, or it doesn't list the status. */
export function statusSettings(config: Config, board: BoardInfo, status: string): StatusSettings {
    const file = join(config.promptsDir, board.workflow ?? board.id, 'statuses.json');

    if (! fs.existsSync(file)) {
        return {};
    }

    try {
        return settings.parse(JSON.parse(fs.readFileSync(file, 'utf8')))[status] ?? {};
    } catch (error) {
        const message = error instanceof z.ZodError ? z.prettifyError(error) : String(error);
        throw new ConfigError(`Invalid ${file}:\n${message}`, { cause: error });
    }
}

/** {{TICKET}}, {{BOARD}}, {{PROJECT}}, {{STATUS}}, {{TICKET_PATH}}, {{DATE}}. Replaced literally. */
export function render(text: string, ticket: Ticket, board: BoardInfo, ticketDir: string, date = new Date()): string {
    const values: Record<string, string> = {
        TICKET: ticket.id,
        BOARD: board.prefix,
        PROJECT: board.id,
        STATUS: ticket.status,
        // the copy of the ticket's markdown in the worktree, which is sent back after the run
        TICKET_PATH: join(ticketDir, 'ticket.md'),
        DATE: date.toISOString().slice(0, 10),
    };

    return Object.entries(values).reduce((result, [key, value]) => result.split(`{{${key}}}`).join(value), text);
}
