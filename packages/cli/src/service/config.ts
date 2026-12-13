import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { ConfigError } from '#src/service/errors';

const text = z.string().trim().min(1);
// IDs become folder names. Lowercase only, because macOS folders ignore case.
const slug = z.string().regex(/^[a-z][a-z0-9-]*$/, 'must be lowercase letters, digits and dashes');
/** The key is the ID. An id field may repeat it, but has to match. */
const named = z.strictObject({ id: z.exactOptional(slug), label: text });

const status = named.extend({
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

const column = named.extend({
    start: z.exactOptional(z.boolean()),
    end: z.exactOptional(z.boolean()),
    /** Set to false for columns where tickets mostly sit and wait. Counts when left out. */
    countsTowardWip: z.exactOptional(z.boolean()),
    statuses: z.record(z.string(), status),
});

const columns = z.record(z.string(), column);
const wipLimit = z.exactOptional(z.int().positive());

/** Columns and a WIP limit that several boards share. */
const workflow = z.strictObject({ wipLimit, columns });

const board = named.extend({
    prefix: z.string().regex(/^[A-Z][A-Z0-9]*$/, 'must be uppercase letters and digits'),
    /** Most tickets that can be started but not finished. No limit when left out. Wins over the workflow's. */
    wipLimit,
    /** The board's own columns, or the name of a workflow. One of the two. */
    columns: z.exactOptional(columns),
    workflow: z.exactOptional(slug),
});

const kanbanConfig = z.strictObject({
    root: text,
    fileType: z.string().regex(/^[A-Za-z0-9]+$/, 'must be an extension without the dot'),
    workflows: z.record(z.string(), workflow).default({}),
    boards: z.record(z.string(), board),
}).superRefine((config, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    const prefixes = new Map<string, string>();

    for (const [name, shared] of Object.entries(config.workflows)) {
        checkKey(name, (message) => issue(['workflows', name], message));
        checkColumns(shared.columns, (subPath, message) => issue(['workflows', name, ...subPath], message));
    }

    for (const [boardKey, board] of Object.entries(config.boards)) {
        const path = ['boards', boardKey];
        checkId(board, boardKey, (message) => issue([...path, 'id'], message));

        const prefixOwner = prefixes.get(board.prefix);
        if (prefixOwner !== undefined) {
            issue([...path, 'prefix'], `"${board.prefix}" is already used by board "${prefixOwner}"`);
        }
        prefixes.set(board.prefix, boardKey);

        if (board.columns !== undefined && board.workflow !== undefined) {
            issue(path, 'has columns and a workflow: give one of the two');
        } else if (board.columns === undefined && board.workflow === undefined) {
            issue(path, 'needs columns or a workflow');
        } else if (board.workflow !== undefined && config.workflows[board.workflow] === undefined) {
            issue([...path, 'workflow'], `"${board.workflow}" is not in workflows`);
        } else if (board.columns !== undefined) {
            checkColumns(board.columns, (subPath, message) => issue([...path, ...subPath], message));
        }
    }
});

/** Keys are IDs, which become folder names. */
function checkKey(key: string, issue: (message: string) => void): void {
    if (! slug.safeParse(key).success) {
        issue('must be lowercase letters, digits and dashes');
    }
}

function checkId(value: { id?: string }, key: string, issue: (message: string) => void): void {
    checkKey(key, issue);

    if (value.id !== undefined && value.id !== key) {
        issue(`must match its key "${key}"`);
    }
}

function checkColumns(
    record: z.infer<typeof columns>,
    issue: (path: string[], message: string) => void
): void {
    const entries = Object.entries(record);
    const start = entries.filter(([, column]) => column.start);
    const end = entries.filter(([, column]) => column.end);

    if (start.length !== 1) {
        issue(['columns'], `must have exactly one start column, found ${start.length}`);
    }

    if (end.length !== 1) {
        issue(['columns'], `must have exactly one end column, found ${end.length}`);
    }

    // which column each status sits in
    const owners = new Map<string, string>();

    for (const [columnKey, column] of entries) {
        const path = ['columns', columnKey];
        checkId(column, columnKey, (message) => issue([...path, 'id'], message));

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
            checkId(status, statusKey, (message) => issue([...statusPath, 'id'], message));

            if (column.end && status.delayMinutes !== undefined) {
                issue([...statusPath, 'delayMinutes'], 'is not for the end column, where nothing is left to do');
            }

            // edges only name a status, so it has to point to one column on the board
            const owner = owners.get(statusKey);
            if (owner !== undefined) {
                issue(statusPath, `is already in column "${owner}"`);
            }
            owners.set(statusKey, columnKey);
        }
    }

    for (const [columnKey, column] of entries) {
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

type Named<T> = Omit<T, 'id'> & { id: string };

export type StatusConfig = Named<z.infer<typeof status>>;
export type ColumnConfig = Named<Omit<z.infer<typeof column>, 'statuses'>> & { statuses: Record<string, StatusConfig> };
/** A board with its workflow's columns filled in. */
export type BoardConfig = Named<Omit<z.infer<typeof board>, 'columns'>> & { columns: Record<string, ColumnConfig> };
export type KanbanConfig = { root: string; fileType: string; boards: Record<string, BoardConfig> };

/** Fills in every id from its key, and each board's columns and WIP limit from its workflow. */
function resolveConfig(input: z.infer<typeof kanbanConfig>): KanbanConfig {
    const withIds = <T, R>(record: Record<string, T>, fn: (value: T) => R) =>
        Object.fromEntries(Object.entries(record).map(([id, value]) => [id, { ...fn(value), id }]));

    return {
        root: input.root,
        fileType: input.fileType,
        boards: withIds(input.boards, ({ columns: own, wipLimit, ...board }) => {
            const shared = board.workflow === undefined ? undefined : input.workflows[board.workflow];
            const limit = wipLimit ?? shared?.wipLimit;

            return {
                ...board,
                ...(limit === undefined ? {} : { wipLimit: limit }),
                columns: withIds(own ?? shared!.columns, ({ statuses, ...column }) => ({
                    ...column,
                    statuses: withIds(statuses, (status) => status),
                })),
            };
        }),
    };
}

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
    return resolveConfig(kanbanConfig.parse(config));
}
