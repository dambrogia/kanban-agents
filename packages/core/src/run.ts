/** How a run ended. The commit sets moved or committed, and an abort says which of the others, or aborted. */
export const RUN_OUTCOMES = [
    'moved', 'committed', 'failed', 'timed-out', 'paused', 'no-prompt', 'conflict', 'blocked', 'retry', 'no-fit', 'lost', 'unreachable', 'aborted',
] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/** What one model used in a run. Which model it was is what actually ran, which the config may not have named. */
export type RunModelUsage = { model: string; input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number };

/** What a run used, as the agent's result says. Every field may be missing, because a run may end without a result. */
export type RunUsage = {
    /** The agent's wall time. */
    agentMs?: number | undefined;
    apiMs?: number | undefined;
    turns?: number | undefined;
    sessionId?: string | undefined;
    /** Totals over every model. */
    tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined;
    costUsd?: number | undefined;
    models?: RunModelUsage[] | undefined;
};

/** What a hold may say about its run. Without an id, the server makes one. */
export type RunDetails = {
    id?: string | undefined;
    agent?: string | undefined;
    /** The model the config asked for. */
    model?: string | undefined;
    attempt?: number | undefined;
};

/** The row a hold writes. */
export type RunStart = {
    /** A UUID. */
    id: string;
    ticket: string;
    board: string;
    /** The dispatcher's token name. */
    dispatcher: string;
    /** The hold's by. */
    holder: string;
    startStatus: string;
    agent: string | null;
    model: string | null;
    attempt: number | null;
    startedAt: string;
};

/** What a commit or an abort adds to the row. */
export type RunEnd = { at: string; status: string; outcome: RunOutcome; usage?: RunUsage | undefined };

/** A run as it is stored. What is unknown is null, never 0. */
export type RunRecord = RunStart & {
    endedAt: string | null;
    endStatus: string | null;
    outcome: RunOutcome | null;
    agentMs: number | null;
    apiMs: number | null;
    turns: number | null;
    sessionId: string | null;
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    costUsd: number | null;
};

/** A run with the models it used. */
export type Run = RunRecord & { models: RunModelUsage[] };

export type RunFilter = {
    board?: string | undefined;
    ticket?: string | undefined;
    /** The status the run started in. */
    status?: string | undefined;
    outcome?: RunOutcome | undefined;
    /** Started at or after this time. */
    since?: string | undefined;
    /** Started before this time. */
    until?: string | undefined;
    /** Only runs that have no end. */
    open?: boolean | undefined;
    /** Only runs after this one, in the order of (startedAt, id). */
    after?: { startedAt: string; id: string } | undefined;
    limit?: number | undefined;
};

export interface RunStore {
    start(run: RunStart): Promise<void>;
    /** Completes the run, if it has no end yet. Returns whether it did: the row never changes after that. */
    end(id: string, end: RunEnd): Promise<boolean>;
    get(id: string): Promise<Run | undefined>;
    /** Oldest first, by (startedAt, id). */
    list(filter: RunFilter): Promise<RunRecord[]>;
}
