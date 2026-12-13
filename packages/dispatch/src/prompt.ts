import * as fs from 'node:fs';
import { join } from 'node:path';
import type { Config } from '#src/config';
import type { BoardInfo, Ticket } from '#src/kanban';

export type Prompt = {
    file: string;
    text: string;
    model?: string | undefined;
    maxTurns?: number | undefined;
    timeoutMinutes?: number | undefined;
};

/** Where the prompt for the ticket's status is: <promptsDir>/<workflow, or board ID>/<column>/<status>.md. */
export function promptPath(config: Config, board: BoardInfo, ticket: Ticket): string {
    return join(config.promptsDir, board.workflow ?? board.id, ticket.column, `${ticket.status}.md`);
}

/** The prompt for the ticket's status. Undefined if there is none. */
export function promptFor(config: Config, board: BoardInfo, ticket: Ticket): Prompt | undefined {
    const file = promptPath(config, board, ticket);

    if (! fs.existsSync(file)) {
        return undefined;
    }

    const { meta, body } = frontmatter(fs.readFileSync(file, 'utf8'));
    const number = (key: string) => meta[key] === undefined ? undefined : Number(meta[key]);

    return { file, text: body, model: meta.model, maxTurns: number('maxTurns'), timeoutMinutes: number('timeoutMinutes') };
}

/** {{TICKET}}, {{BOARD}}, {{STATUS}}, {{TICKET_PATH}}, {{DATE}}. Replaced literally. */
export function render(text: string, ticket: Ticket, date = new Date()): string {
    const values: Record<string, string> = {
        TICKET: ticket.id,
        BOARD: ticket.id.slice(0, ticket.id.lastIndexOf('-')),
        STATUS: ticket.status,
        TICKET_PATH: ticket.path,
        DATE: date.toISOString().slice(0, 10),
    };

    return Object.entries(values).reduce((result, [key, value]) => result.split(`{{${key}}}`).join(value), text);
}

/** Simple "key: value" lines between --- markers. */
function frontmatter(text: string): { meta: Record<string, string>; body: string } {
    const match = /^---\n([\s\S]*?)\n---\n?/.exec(text);

    if (match === null) {
        return { meta: {}, body: text };
    }

    const meta = Object.fromEntries(match[1]!.split('\n').flatMap((line) => {
        const at = line.indexOf(':');
        return at === -1 ? [] : [[line.slice(0, at).trim(), line.slice(at + 1).trim()]];
    }));

    return { meta, body: text.slice(match[0].length) };
}
