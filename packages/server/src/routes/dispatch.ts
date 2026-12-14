import { z } from '@hono/zod-openapi';
import { ConflictError, NotFoundError } from '@kanban-agents/core';
import { allow, createToken } from '../auth.js';
import { route, type App, type Context } from '../app.js';
import { NewTokenSchema, summary, TicketSummarySchema } from '../schemas.js';

const ticket = z.object({ id: z.string().openapi({ example: 'DEV-12' }) });
const body = <T extends z.ZodType>(schema: T) => ({ body: { content: { 'application/json': { schema } }, required: true } });
const roles: ('human' | 'dispatcher')[] = ['human', 'dispatcher'];

/** The queue, and the runs on its tickets. For dispatchers, and the owner. */
export function registerDispatch(app: App, context: Context): void {
    app.openapi(route({
        method: 'post', path: '/dispatch/pop', roles,
        summary: 'Take the next ticket, so nobody else gets it. Several boards are one queue. null if there is none, or enough are taken',
        request: body(z.object({ boards: z.array(z.string()).min(1), statuses: z.array(z.string()).optional(), maxTaken: z.int().positive().optional() })),
        response: TicketSummarySchema.nullable(),
    }), async (c) => {
        allow(c.get('caller'), ...roles);
        const { boards, ...options } = c.req.valid('json');
        const popped = await (await context.current()).pop(boards, { ...options, author: c.get('caller').name });

        return c.json(popped === undefined ? null : summary(popped), 200);
    });

    /** A route on one ticket that returns it afterwards. */
    const action = <S extends z.ZodObject>(path: string, summaryText: string, schema: S, run: (id: string, input: z.infer<S>, author: string) => Promise<Parameters<typeof summary>[0]>) => {
        app.openapi(route({
            method: 'post', path: `/dispatch/tickets/{id}/${path}`, roles, summary: summaryText,
            request: { params: ticket, ...body(schema) },
            response: TicketSummarySchema,
        }), async (c) => {
            const caller = c.get('caller');
            allow(caller, ...roles);

            // validated by the route; its generic schema hides the types from valid()
            const valid = c.req.valid.bind(c.req) as unknown as (target: 'param' | 'json') => unknown;
            const { id } = valid('param') as { id: string };

            return c.json(summary(await run(id, valid('json') as z.infer<S>, caller.name)), 200);
        });
    };

    const none = z.object({});

    action('hold', 'Keep a taken ticket out of the queue until commit or abort. Moves made meanwhile are only recorded',
        z.object({ by: z.string() }), async (id, { by }) => (await context.current()).hold(id, by));
    action('heartbeat', 'Show that work on the ticket is still going, and restart its stale clock',
        none, async (id, _, author) => (await context.current()).heartbeat(id, author));
    action('commit', "End the hold, and apply the move made while it was held. Revokes the run's agent tokens",
        none, async (id, _, author) => endRun(context, id, (await context.current()).commit(id, author)));
    action('abort', "End the hold, discard the move made while it was held, and put the ticket back in the queue. Revokes the run's agent tokens",
        z.object({ reason: z.string() }), async (id, { reason }, author) => endRun(context, id, (await context.current()).abort(id, reason, author)));
    action('release', 'Put a taken ticket back in the queue',
        none, async (id, _, author) => (await context.current()).release(id, author));
    action('delay', 'Keep the ticket out of the queue for this long from now. 0 ends the wait',
        z.object({ minutes: z.int().min(0) }), async (id, { minutes }) => (await context.current()).update(id, { delayMinutes: minutes }));
    action('assign', 'Replace who works on the ticket next',
        z.object({ assignees: z.array(z.string()) }), async (id, { assignees }) => (await context.current()).update(id, { assignees }));
    action('block', 'Block the ticket on another ticket, or on a reason for the owner',
        z.object({ ticket: z.string().optional(), reason: z.string().optional() }), async (id, by, author) => (await context.current()).block(id, by, author));

    app.openapi(route({
        method: 'post', path: '/dispatch/agent-tokens', roles, status: 201,
        summary: 'A token for the agent of one run, which may only change the held ticket and the tickets it creates. Revoked by commit and abort',
        request: body(z.object({ ticket: z.string(), run: z.string(), name: z.string(), minutes: z.int().positive() })),
        response: NewTokenSchema,
    }), async (c) => {
        const caller = c.get('caller');
        allow(caller, ...roles);
        const { ticket: id, run, name, minutes } = c.req.valid('json');
        const { ticket: held } = await (await context.current()).ticket(id);

        if (held.hold === null) {
            throw new ConflictError(`${id} is not held, so it has no run to give a token to`);
        }

        return c.json(await createToken(context.storage, {
            name: `${name} (${id} ${run})`, role: 'agent', scope: { ticket: id, run }, createdBy: caller.name, minutes,
        }), 201);
    });

    app.openapi(route({
        method: 'delete', path: '/dispatch/agent-tokens/{tokenId}', roles, summary: 'Revoke an agent token',
        request: { params: z.object({ tokenId: z.string() }) },
        response: z.object({ revoked: z.boolean() }),
    }), async (c) => {
        allow(c.get('caller'), ...roles);
        const { tokenId } = c.req.valid('param');
        const at = new Date().toISOString();
        const revoked = await context.storage.transaction(async (tx) => {
            const found = (await tx.tokens.list()).find((token) => token.id === tokenId);

            if (found === undefined || found.role !== 'agent') {
                throw new NotFoundError(`No agent token ${tokenId}`);
            }

            return tx.tokens.revoke(tokenId, at);
        });

        return c.json({ revoked }, 200);
    });
}

/** A run ends with commit or abort, and its agent tokens with it. */
async function endRun<T>(context: Context, id: string, result: Promise<T>): Promise<T> {
    const done = await result;
    await context.storage.transaction((tx) => tx.tokens.revokeForTicket(id, new Date().toISOString()));

    return done;
}
