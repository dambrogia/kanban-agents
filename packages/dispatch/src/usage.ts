import * as fs from 'node:fs';
import type { RunUsageInput } from '@kanban-agents/client';

const num = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** The last line of the log that is a JSON object with type "result", which is what Claude Code prints when it ends. */
function resultLine(log: string): Record<string, unknown> | undefined {
    const lines = log.split('\n');

    for (let index = lines.length - 1; index >= 0; index--) {
        const line = lines[index]!.trim();

        if (! line.startsWith('{')) {
            continue;
        }

        try {
            const parsed: unknown = JSON.parse(line);

            if (typeof parsed === 'object' && parsed !== null && (parsed as { type?: unknown }).type === 'result') {
                return parsed as Record<string, unknown>;
            }
        } catch {
            // stderr, or a line of something else
        }
    }

    return undefined;
}

/**
 * What the run used: the agent's wall time, which the supervisor measured, and what the result line of the log says. A
 * run killed before it printed a result has only the time. A figure the result doesn't have is left out, never made 0.
 */
export function usageFrom(log: string, agentMs: number): RunUsageInput {
    const usage: RunUsageInput = { agentMs };
    const result = resultLine(log);

    if (result === undefined) {
        return usage;
    }

    const apiMs = num(result.duration_api_ms);
    const turns = num(result.num_turns);
    const costUsd = num(result.total_cost_usd);
    const total = result.usage as Record<string, unknown> | undefined;
    const tokens = total === undefined || total === null ? undefined : {
        input: num(total.input_tokens), output: num(total.output_tokens),
        cacheRead: num(total.cache_read_input_tokens), cacheWrite: num(total.cache_creation_input_tokens),
    };

    if (apiMs !== undefined) {
        usage.apiMs = apiMs;
    }

    if (turns !== undefined) {
        usage.turns = turns;
    }

    if (typeof result.session_id === 'string') {
        usage.sessionId = result.session_id;
    }

    if (costUsd !== undefined) {
        usage.costUsd = costUsd;
    }

    if (tokens !== undefined && tokens.input !== undefined && tokens.output !== undefined && tokens.cacheRead !== undefined && tokens.cacheWrite !== undefined) {
        usage.tokens = { input: tokens.input, output: tokens.output, cacheRead: tokens.cacheRead, cacheWrite: tokens.cacheWrite };
    }

    const models = Object.entries((result.modelUsage ?? {}) as Record<string, Record<string, unknown>>).flatMap(([model, used]) => {
        const input = num(used?.inputTokens);
        const output = num(used?.outputTokens);
        const cacheRead = num(used?.cacheReadInputTokens);
        const cacheWrite = num(used?.cacheCreationInputTokens);
        const cost = num(used?.costUSD);

        return input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined || cost === undefined
            ? []
            : [{ model, input, output, cacheRead, cacheWrite, costUsd: cost }];
    });

    if (models.length > 0) {
        usage.models = models;
    }

    return usage;
}

/** The run's usage from its log file. The log may be missing, if the agent never started. */
export function usageFromFile(file: string, agentMs: number): RunUsageInput {
    try {
        return usageFrom(fs.readFileSync(file, 'utf8'), agentMs);
    } catch {
        return { agentMs };
    }
}
