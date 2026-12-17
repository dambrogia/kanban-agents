import { InvalidError, type LogEntry, type RunEnd, type RunModelUsage } from '@kanban-agents/core';

/** Parameters per statement, kept well below what either database allows. */
const CHUNK = 500;

/** UTF-8 without NUL bytes. */
export function isText(bytes: Uint8Array): boolean {
    if (bytes.includes(0)) {
        return false;
    }

    try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return true;
    } catch {
        return false;
    }
}

export function chunks<T>(items: T[]): T[][] {
    return Array.from({ length: Math.ceil(items.length / CHUNK) }, (_, index) => items.slice(index * CHUNK, (index + 1) * CHUNK));
}

/** Tag values in the order of their names, as the search index has them. */
export function tagText(tags: Record<string, string>): string {
    return Object.keys(tags).sort().map((name) => tags[name]).join(' ');
}

/**
 * Fails on a NUL character in any string of the value, such as a ticket's markdown or a log entry. postgres can't
 * store one in text, so neither store takes one, and both behave the same.
 */
export function assertNoNul(value: unknown, what: string): void {
    if (hasNul(value)) {
        throw new InvalidError(`The ${what} contains a NUL character, which can't be stored`);
    }
}

function hasNul(value: unknown): boolean {
    if (typeof value === 'string') {
        return value.includes('\0');
    }

    if (Array.isArray(value)) {
        return value.some(hasNul);
    }

    if (value !== null && typeof value === 'object') {
        return Object.entries(value).some(([key, item]) => key.includes('\0') || hasNul(item));
    }

    return false;
}

/** Escapes a prefix for LIKE … ESCAPE '\'. */
export function likePrefix(prefix: string): string {
    return `${prefix.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/**
 * The words of a text as the search index takes them: runs of letters and digits, lowercased and without accents,
 * separated by spaces. sqlite's unicode61 tokenizer with remove_diacritics does the same, so postgres, which gets
 * only these words, finds the same tickets whatever its locale.
 */
export function searchWords(text: string): string {
    return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]+/gu)?.join(' ') ?? '';
}

/** What the log table copies out of an entry, for reads. */
export function logColumns(entry: LogEntry) {
    return { hitl: 'hitl' in entry ? entry.hitl ?? null : null, run: entry.run ?? null, role: entry.role ?? null };
}

/** The columns a run's end sets. What the usage doesn't say is null, never 0. */
export function runEndColumns({ at, status, outcome, usage }: RunEnd) {
    return {
        endedAt: at,
        endStatus: status,
        outcome,
        agentMs: usage?.agentMs ?? null,
        apiMs: usage?.apiMs ?? null,
        turns: usage?.turns ?? null,
        sessionId: usage?.sessionId ?? null,
        inputTokens: usage?.tokens?.input ?? null,
        outputTokens: usage?.tokens?.output ?? null,
        cacheReadTokens: usage?.tokens?.cacheRead ?? null,
        cacheWriteTokens: usage?.tokens?.cacheWrite ?? null,
        costUsd: usage?.costUsd ?? null,
    };
}

export function runModelRows(runId: string, models: RunModelUsage[] | undefined) {
    // one row per model, even if a result names it twice
    const merged = new Map<string, RunModelUsage>();

    for (const usage of models ?? []) {
        const seen = merged.get(usage.model);
        merged.set(usage.model, seen === undefined ? usage : {
            model: usage.model,
            input: seen.input + usage.input,
            output: seen.output + usage.output,
            cacheRead: seen.cacheRead + usage.cacheRead,
            cacheWrite: seen.cacheWrite + usage.cacheWrite,
            costUsd: seen.costUsd + usage.costUsd,
        });
    }

    return [...merged.values()].map((usage) => ({
        runId,
        model: usage.model,
        inputTokens: usage.input,
        outputTokens: usage.output,
        cacheReadTokens: usage.cacheRead,
        cacheWriteTokens: usage.cacheWrite,
        costUsd: usage.costUsd,
    }));
}

/** The default and the most runs a list returns. */
export const RUN_LIMIT = 100;
export const RUN_LIMIT_MAX = 1000;
