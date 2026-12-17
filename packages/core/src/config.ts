import { z } from 'zod';
import { ConfigError } from './errors.js';

/** Why people handle a status: it is planned that way, or it exists for what went wrong. */
export const HITL_KINDS = ['by-design', 'on-error'] as const;
export type Hitl = (typeof HITL_KINDS)[number];

const text = z.string().trim().min(1);
// IDs are used in URLs and file names. Lowercase only, because macOS folders ignore case.
const slug = z.string().regex(/^[a-z][a-z0-9-]*$/, 'must be lowercase letters, digits and dashes');
/** The key is the ID. An id field may repeat it, but has to match. */
const named = z.strictObject({ id: z.exactOptional(slug), label: text });

const status = named.extend({
    /** Minutes without activity before a waiting ticket here counts as stale. Null means never. */
    staleAfterMinutes: z.number().positive().nullable(),
    /** The same for a taken ticket here, whose agent probably died. */
    takenStaleAfterMinutes: z.number().positive().nullable(),
    /**
     * Set for statuses where people do the work, so agents don't get these tickets. by-design is a status that is
     * meant to wait for a person, such as an approval. on-error is one that only handles what went wrong, which
     * is what to reduce. False when left out.
     */
    hitl: z.exactOptional(z.union([z.literal(false), z.enum(HITL_KINDS)])),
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

const MB = 1024 * 1024;

/** The largest single file: an export holds each markdown and attachment as a file, and reads files up to this size. */
export const MAX_FILE_BYTES = 64 * MB;

/** Sizes in bytes. */
const limits = z.strictObject({
    /** The ticket's markdown. */
    ticketBytes: z.int().positive().max(MAX_FILE_BYTES).default(64 * 1024),
    /** One attachment. */
    attachmentBytes: z.int().positive().max(MAX_FILE_BYTES).default(10 * MB),
    /** All of a ticket's attachments together. */
    ticketAttachmentBytes: z.int().positive().default(50 * MB),
});

/** How urgent a notification is. action: a ticket waits on a person. */
export const LEVELS = ['info', 'action', 'warn', 'error', 'critical'] as const;
export type Level = typeof LEVELS[number];

const sinkBase = {
    /** Shown in the outbox, so a failing sink can be told apart. Defaults to the type and its position. */
    name: z.exactOptional(slug),
    /** The levels it gets. */
    levels: z.array(z.enum(LEVELS)).min(1),
};
/** Secrets are only ever named by environment variable of the server. */
const envName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'must be the name of an environment variable');

const sink = z.discriminatedUnion('type', [
    z.strictObject({
        type: z.literal('telegram'),
        ...sinkBase,
        botTokenEnv: envName,
        chatIdEnv: envName,
        /** Only for tests. */
        apiUrl: z.exactOptional(z.url()),
    }),
    /** POSTs { level, message, ticket, key, at } as JSON. urlEnv instead of url when the URL is a secret itself, as on Slack. */
    z.strictObject({ type: z.literal('webhook'), ...sinkBase, url: z.exactOptional(z.url()), urlEnv: z.exactOptional(envName), secretEnv: z.exactOptional(envName) })
        .refine((sink) => (sink.url === undefined) !== (sink.urlEnv === undefined), 'needs url or urlEnv, not both'),
    /** Runs a command with KANBAN_NOTIFY_LEVEL, KANBAN_NOTIFY_MESSAGE and KANBAN_NOTIFY_TICKET in its environment. */
    z.strictObject({ type: z.literal('command'), ...sinkBase, run: text }),
]);

/** One notification sink, as the board config and the gate's host config list them. */
export const sinkSchema = sink;

const watch = z.strictObject({
    /** A dispatcher that hasn't called the server for this long is reported, once until it calls again. */
    dispatcherSilentMinutes: z.number().min(2).default(15),
    /** Finished tickets are archived after this many days without a change. Never when left out. */
    archiveDays: z.exactOptional(z.int().positive()),
});

const kanbanConfig = z.strictObject({
    limits: limits.prefault({}),
    /** Where notifications go. Nothing is sent without one. */
    notify: z.array(sink).default([]),
    watch: watch.prefault({}),
    workflows: z.record(z.string(), workflow).default({}),
    boards: z.record(z.string(), board),
}).superRefine((config, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    const sinkNames = config.notify.map((sink, index) => sink.name ?? `${sink.type}-${index + 1}`);

    // the outbox records which sinks got a notification by name
    sinkNames.forEach((name, index) => {
        if (sinkNames.indexOf(name) !== index) {
            issue(['notify', index, 'name'], `"${name}" is already the name of another sink`);
        }
    });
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

/** Keys are IDs. */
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
export type Limits = z.infer<typeof limits>;
export type SinkConfig = z.infer<typeof sink> & { name: string };
export type WatchConfig = z.infer<typeof watch>;
export type KanbanConfig = { limits: Limits; notify: SinkConfig[]; watch: WatchConfig; boards: Record<string, BoardConfig> };

/** Fills in every id from its key, and each board's columns and WIP limit from its workflow. */
function resolveConfig(input: z.infer<typeof kanbanConfig>): KanbanConfig {
    const withIds = <T, R>(record: Record<string, T>, fn: (value: T) => R) =>
        Object.fromEntries(Object.entries(record).map(([id, value]) => [id, { ...fn(value), id }]));

    return {
        limits: input.limits,
        notify: input.notify.map((sink, index) => ({ ...sink, name: sink.name ?? `${sink.type}-${index + 1}` })),
        watch: input.watch,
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

/** Throws a ConfigError that lists every problem. */
export function validateConfig(config: unknown): KanbanConfig {
    try {
        return resolveConfig(kanbanConfig.parse(config));
    } catch (error) {
        if (error instanceof z.ZodError) {
            throw new ConfigError(z.prettifyError(error), { cause: error });
        }

        throw error;
    }
}
