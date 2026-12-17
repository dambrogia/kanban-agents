import { describe, expect, it } from 'vitest';
import { usageFrom } from '#src/usage';

const result = {
    type: 'result', subtype: 'success', is_error: false, duration_ms: 5000, duration_api_ms: 4200, num_turns: 7, session_id: 'abc-123',
    total_cost_usd: 0.42,
    usage: { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 300, cache_creation_input_tokens: 400 },
    modelUsage: {
        'claude-opus': { inputTokens: 90, outputTokens: 150, cacheReadInputTokens: 300, cacheCreationInputTokens: 400, costUSD: 0.4 },
        'claude-haiku': { inputTokens: 10, outputTokens: 50, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.02 },
    },
};

describe('the usage of a run', () => {
    it('is read from the result line of the log', () => {
        expect(usageFrom(`${JSON.stringify(result)}\n`, 1234)).toEqual({
            agentMs: 1234, apiMs: 4200, turns: 7, sessionId: 'abc-123', costUsd: 0.42,
            tokens: { input: 100, output: 200, cacheRead: 300, cacheWrite: 400 },
            models: [
                { model: 'claude-opus', input: 90, output: 150, cacheRead: 300, cacheWrite: 400, costUsd: 0.4 },
                { model: 'claude-haiku', input: 10, output: 50, cacheRead: 0, cacheWrite: 0, costUsd: 0.02 },
            ],
        });
    });

    it('reads the result of a run that ended in an error as well', () => {
        const error = { type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 30, total_cost_usd: 1.5, session_id: 's' };

        expect(usageFrom(JSON.stringify(error), 10)).toEqual({ agentMs: 10, turns: 30, costUsd: 1.5, sessionId: 's' });
    });

    it('has only the time when there is no result, and never makes up zeros', () => {
        expect(usageFrom('', 55)).toEqual({ agentMs: 55 });
        expect(usageFrom('Killed\nsome stderr\n{"type":"assistant","message":{}}\n{ broken json', 55)).toEqual({ agentMs: 55 });
        expect(usageFrom(JSON.stringify({ type: 'result' }), 55)).toEqual({ agentMs: 55 });
        // a half-empty usage gives no totals, rather than totals with zeros in them
        expect(usageFrom(JSON.stringify({ type: 'result', usage: { input_tokens: 5 }, modelUsage: { m: { inputTokens: 1 } } }), 1)).toEqual({ agentMs: 1 });
    });

    it('takes the last result among lines of the log, whatever is mixed in', () => {
        const first = { ...result, total_cost_usd: 9, session_id: 'old' };
        const log = [
            'warning from stderr',
            JSON.stringify(first),
            JSON.stringify({ type: 'system', note: 'not a result' }),
            JSON.stringify(result),
            'trailing stderr line',
            '',
        ].join('\n');

        expect(usageFrom(log, 1)).toMatchObject({ sessionId: 'abc-123', costUsd: 0.42 });
    });
});
