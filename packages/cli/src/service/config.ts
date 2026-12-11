import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { ConfigError } from '#src/service/errors';

const text = z.string().trim().min(1);
// IDs become folder names. Lowercase only, because macOS folders ignore case.
const slug = z.string().regex(/^[a-z][a-z0-9-]*$/, 'must be lowercase letters, digits and dashes');
const id = z.strictObject({ id: slug, label: text });

const status = id.extend({
    /** Minutes without activity before a waiting ticket here counts as stale. Null means never. */
    staleAfterMinutes: z.number().positive().nullable(),
    /** The same for a taken ticket here, whose agent probably died. */
    takenStaleAfterMinutes: z.number().positive().nullable(),
    /** Set to false for statuses where people do the work, so agents don't get these tickets. */
    queued: z.exactOptional(z.boolean()),
    /** Tickets that enter this status this many times are going in circles. */
    loopingAfterVisits: z.exactOptional(z.int().positive()),
    /** Keeps tickets out of the queue for this long after they enter this status. */
    delayMinutes: z.exactOptional(z.number().positive()),
    /** Statuses a ticket can move to from this one, with when to choose each. */
    edges: z.record(z.string(), text),
});

const column = id.extend({
    start: z.exactOptional(z.boolean()),
    end: z.exactOptional(z.boolean()),
    /** Set to false for columns where tickets mostly sit and wait. Counts when left out. */
    countsTowardWip: z.exactOptional(z.boolean()),
    statuses: z.record(z.string(), status),
});

const board = id.extend({
    prefix: z.string().regex(/^[A-Z][A-Z0-9]*$/, 'must be uppercase letters and digits'),
    /** Most tickets that can be started but not finished. No limit when left out. */
    wipLimit: z.exactOptional(z.int().positive()),
    columns: z.record(z.string(), column),
});

const kanbanConfig = z.strictObject({
    statuses: z.array(slug),
    root: text,
    fileType: z.string().regex(/^[A-Za-z0-9]+$/, 'must be an extension without the dot'),
    boards: z.record(z.string(), board),
}).superRefine((config, ctx) => {
    const issue = (path: string[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    const prefixes = new Map<string, string>();

    for (const [boardKey, board] of Object.entries(config.boards)) {
        const path = ['boards', boardKey];

        if (board.id !== boardKey) {
            issue([...path, 'id'], `must match its key "${boardKey}"`);
        }

        const prefixOwner = prefixes.get(board.prefix);
        if (prefixOwner !== undefined) {
            issue([...path, 'prefix'], `"${board.prefix}" is already used by board "${prefixOwner}"`);
        }
        prefixes.set(board.prefix, boardKey);

        checkColumns(board, config.statuses, (subPath, message) => issue([...path, ...subPath], message));
    }
});

function checkColumns(
    board: BoardConfig,
    declared: string[],
    issue: (path: string[], message: string) => void
): void {
    const columns = Object.entries(board.columns);
    const start = columns.filter(([, column]) => column.start);
    const end = columns.filter(([, column]) => column.end);

    if (start.length !== 1) {
        issue(['columns'], `must have exactly one start column, found ${start.length}`);
    }

    if (end.length !== 1) {
        issue(['columns'], `must have exactly one end column, found ${end.length}`);
    }

    // which column each status sits in
    const owners = new Map<string, string>();

    for (const [columnKey, column] of columns) {
        const path = ['columns', columnKey];

        if (column.id !== columnKey) {
            issue([...path, 'id'], `must match its key "${columnKey}"`);
        }

        if (column.start && column.end) {
            issue(path, 'cannot be both the start and the end column');
        }

        if (column.countsTowardWip !== undefined && (column.start || column.end)) {
            issue([...path, 'countsTowardWip'], 'is only for columns between the start and the end');
        }

        if (column.start && Object.keys(column.statuses).length === 0) {
            issue([...path, 'statuses'], 'the start column needs a status for new tickets');
        }

        for (const [statusKey, status] of Object.entries(column.statuses)) {
            const statusPath = [...path, 'statuses', statusKey];

            if (status.id !== statusKey) {
                issue([...statusPath, 'id'], `must match its key "${statusKey}"`);
            }

            if (! declared.includes(statusKey)) {
                issue(statusPath, 'is missing from the top-level statuses list');
            }

            if (column.end && status.delayMinutes !== undefined) {
                issue([...statusPath, 'delayMinutes'], 'is not for the end column, where nothing is left to do');
            }

            // edges only name a status, so it has to point to one column on the board
            const owner = owners.get(statusKey);
            if (owner !== undefined) {
                issue(statusPath, `is already in column "${owner}" of this board`);
            }
            owners.set(statusKey, columnKey);
        }
    }

    for (const [columnKey, column] of columns) {
        for (const [statusKey, status] of Object.entries(column.statuses)) {
            for (const edge of Object.keys(status.edges)) {
                if (! owners.has(edge)) {
                    issue(
                        ['columns', columnKey, 'statuses', statusKey, 'edges'],
                        `"${edge}" is not a status on this board`
                    );
                }
            }
        }
    }
}

export type KanbanConfig = z.infer<typeof kanbanConfig>;
export type BoardConfig = z.infer<typeof board>;
export type ColumnConfig = z.infer<typeof column>;
export type StatusConfig = z.infer<typeof status>;

export function config(file: string): KanbanConfig {
    try {
        const parsed = validateConfig(JSON.parse(readFileSync(file, 'utf8')));

        // agents run from different directories but have to share one root
        return { ...parsed, root: resolve(dirname(file), parsed.root) };
    } catch (error) {
        const message = error instanceof z.ZodError ? z.prettifyError(error) : String(error);
        throw new ConfigError(`Invalid config file ${file}:\n${message}`, { cause: error });
    }
}

export function validateConfig(config: unknown): KanbanConfig {
    return kanbanConfig.parse(config);
}
