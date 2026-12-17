import { z } from '@hono/zod-openapi';
import { RunDetailsSchema, RunSchema, RUN_OUTCOME_VALUES } from '@kanban-agents/api';
import { NotFoundError } from '@kanban-agents/core';
import { route, type App, type Context } from '../app.js';

const roles: 'human'[] = ['human'];
const MAX_RUNS = 1000;

/** Every dispatched run with its time, outcome, tokens and cost. Only for the owner. */
export function registerRuns(app: App, context: Context): void {
    app.openapi(route({
        method: 'get', path: '/runs', roles,
        summary: 'The runs, oldest first. Page with after, which is the last run of the page before',
        request: {
            query: z.object({
                board: z.string().optional(),
                ticket: z.string().optional(),
                status: z.string().optional().openapi({ description: 'The status the run started in' }),
                outcome: z.enum(RUN_OUTCOME_VALUES).optional(),
                since: z.string().optional().openapi({ description: 'Started at or after this time' }),
                until: z.string().optional().openapi({ description: 'Started before this time' }),
                open: z.enum(['true', 'false']).transform((value) => value === 'true').optional().openapi({ description: 'true: only runs that have no end' }),
                after: z.string().optional().openapi({ description: 'A run ID: only runs after it' }),
                limit: z.coerce.number().int().positive().max(MAX_RUNS).default(100),
            }),
        },
        response: z.array(RunSchema),
    }), async (c) => {
        const { after, board, ...filter } = c.req.valid('query');
        // a prefix or an ID, like the other routes take, as the runs keep the ID
        const boardId = board === undefined ? undefined : (await context.current()).board(board).id;

        return c.json(await context.storage.transaction(async (tx) => {
            let cursor: { startedAt: string; id: string } | undefined;

            if (after !== undefined) {
                const last = await tx.runs.get(after);

                if (last === undefined) {
                    throw new NotFoundError(`No run ${after}`);
                }

                cursor = { startedAt: last.startedAt, id: last.id };
            }

            return tx.runs.list({ ...filter, board: boardId, after: cursor });
        }, { readonly: true }), 200);
    });

    app.openapi(route({
        method: 'get', path: '/runs/{id}', roles, summary: 'One run, with the models it used',
        request: { params: z.object({ id: z.string() }) },
        response: RunDetailsSchema,
    }), async (c) => {
        const { id } = c.req.valid('param');
        const found = await context.storage.transaction((tx) => tx.runs.get(id), { readonly: true });

        if (found === undefined) {
            throw new NotFoundError(`No run ${id}`);
        }

        return c.json(found, 200);
    });
}
