import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { ConfigError } from '#src/errors';

export const CONFIG_FILE = 'kanban-dispatch.json';

const text = z.string().trim().min(1);
const minutes = z.number().positive();

const schema = z.strictObject({
    /**
     * The kanban server, such as http://127.0.0.1:7420. Without it, the dispatcher's own KANBAN_URL, then "url" in
     * ~/.config/kanban/client.json. The token always comes from KANBAN_TOKEN or that file, never from this config.
     */
    url: text.optional(),
    /** The main checkout of the product. Runs get their own worktrees of it. */
    repo: text.default('.'),
    /** The branch that runs start from and merge back into. */
    baseBranch: text.default('main'),
    /**
     * The remote that shares the base branch with other dispatchers, such as origin. Runs start from its base
     * branch, and every merge is pushed to it. Without it, merges stay in the main checkout.
     */
    remote: text.optional(),
    /** Run records, logs and worktrees. Keep it out of git. */
    stateDir: text.default('.kanban-dispatch'),
    /** Each group pops from its boards, up to its own limit. Don't put a board in two groups. */
    groups: z.array(z.strictObject({ boards: z.array(text).min(1), maxTaken: z.int().positive() })).min(1),
    /**
     * Where the prompts are: <promptsDir>/<workflow>/<column>/<status>.md, with the board's workflow from the board
     * config, or the board's ID for a board with its own columns.
     */
    promptsDir: text,
    /** Shell commands, run with the KANBAN_* variables. */
    hooks: z.strictObject({
        /** In a new worktree, before the agent starts. */
        setup: text.optional(),
        /** In the worktree after the agent, before merging. Failing stops the merge. */
        after: text.optional(),
        /** In the main checkout after a merge. */
        afterMerge: text.optional(),
        /**
         * Only when the kanban server can't be reached, which its own notifications can't report: KANBAN_NOTIFY_LEVEL
         * and KANBAN_NOTIFY_MESSAGE. Everything else goes to the server's notification sinks.
         */
        notify: text.optional(),
    }).default({}),
    /** Where a merge conflict is filed as a ticket. The original ticket is blocked by it. */
    conflicts: z.strictObject({ board: text, status: text, priority: z.int().positive().default(1) }),
    runner: z.strictObject({
        command: text.default('claude'),
        args: z.array(z.string()).default(['-p', '--output-format', 'json', '--permission-mode', 'bypassPermissions']),
    }).default({ command: 'claude', args: ['-p', '--output-format', 'json', '--permission-mode', 'bypassPermissions'] }),
    /**
     * A Unix user to run the agent as, through sudo -n -H -u <user>, so it can't read the dispatcher's files or
     * token. Only the run's variables are passed on. The dispatcher's user needs passwordless sudo to that user
     * for the runner command, and the worktrees have to be shared with it through a group.
     */
    runAs: z.string().regex(/^[a-z_][a-z0-9_-]*$/, 'must be a Unix user name').optional(),
    /** The model for statuses whose statuses.json entry doesn't set one, such as sonnet. Claude's own default without it. */
    model: text.optional(),
    /** Used when a status doesn't set its own. */
    timeoutMinutes: minutes.default(45),
    /**
     * Variables of the dispatcher's own environment that the agent and the setup and after hooks get, besides the
     * run's KANBAN_* ones and the basics (PATH, HOME, USER, LANG, LC_*, TERM, TMPDIR, TZ, SHELL). A trailing *
     * matches a prefix. Everything else, such as cloud credentials, stays with the dispatcher.
     */
    passEnv: z.array(text).default(['ANTHROPIC_*', 'CLAUDE_*']),
    /** The setup and after hooks are stopped after this long, and count as failed. */
    hookTimeoutMinutes: minutes.default(10),
    /** How often a run sends a heartbeat to its ticket, so it doesn't look stale. */
    heartbeatMinutes: minutes.default(15),
    /** Failed runs per ticket and status before the ticket is blocked for a person. */
    maxAttempts: z.int().positive().default(2),
    /** Wait before a retry, times the number of the attempt. */
    retryDelayMinutes: minutes.default(10),
    /** How long the queue pauses after a usage limit or an expired login. */
    backoffMinutes: minutes.default(60),
}).refine(
    (config) => config.groups.some((group) => group.boards.includes(config.conflicts.board)),
    { message: 'conflicts.board must be one of the boards in groups: the conflict is resolved in this dispatcher\'s checkout', path: ['conflicts', 'board'] },
);

/** The config with every path made absolute. */
export type Config = z.infer<typeof schema> & { file: string };

/** Uses --config, then KANBAN_DISPATCH_CONFIG, then the nearest kanban-dispatch.json going up from here. */
export function loadConfig(file?: string): Config {
    const configFile = file ?? process.env.KANBAN_DISPATCH_CONFIG ?? nearest(process.cwd());

    if (configFile === undefined) {
        throw new ConfigError(`No ${CONFIG_FILE} found. Use --config <file> or set KANBAN_DISPATCH_CONFIG`);
    }

    let parsed: z.infer<typeof schema>;

    try {
        parsed = schema.parse(JSON.parse(fs.readFileSync(configFile, 'utf8')));
    } catch (error) {
        const message = error instanceof z.ZodError ? z.prettifyError(error) : String(error);
        throw new ConfigError(`Invalid config file ${configFile}:\n${message}`, { cause: error });
    }

    const dir = dirname(resolve(configFile));
    const path = (value: string) => resolve(dir, value);

    return {
        ...parsed,
        file: resolve(configFile),
        repo: path(parsed.repo),
        stateDir: path(parsed.stateDir),
        promptsDir: path(parsed.promptsDir),
    };
}

function nearest(dir: string): string | undefined {
    const file = join(dir, CONFIG_FILE);

    if (fs.existsSync(file)) {
        return file;
    }

    return dirname(dir) === dir ? undefined : nearest(dirname(dir));
}
