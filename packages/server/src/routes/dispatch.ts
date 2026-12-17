import { z } from '@hono/zod-openapi';
import { NewTokenSchema, TicketSummarySchema } from '@kanban-agents/api';
import { checkBoard, ConflictError, ForbiddenError, LEVELS, NotFoundError, RUN_OUTCOMES, type Kanban, type TicketView } from '@kanban-agents/core';
import { RateLimitedError } from '../errors.js';
import { messageKey } from '../workers.js';
import { createToken } from '../auth.js';
import { route, type App, type Context } from '../app.js';
import { summary } from '../present.js';

const ticket = z.object({ id: z.string().openapi({ example: 'DEV-12' }) });
const body = <T extends z.ZodType>(schema: T) => ({ body: { content: { 'application/json': { schema } }, required: true } });
const roles: ('human' | 'dispatcher')[] = ['human', 'dispatcher'];
/** Agent names become part of the agent's token name, so keep them plain. */
const plain = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'must be lowercase letters, digits and dashes').max(64);
/** Every field is optional, because a run may end without a result. */
const usage = z.object({
    agentMs: z.number().nonnegative().optional(),
    apiMs: z.number().nonnegative().optional(),
    turns: z.number().nonnegative().optional(),
    sessionId: z.string().max(200).optional(),
    tokens: z.object({ input: z.number().nonnegative(), output: z.number().nonnegative(), cacheRead: z.number().nonnegative(), cacheWrite: z.number().nonnegative() }).optional(),
    costUsd: z.number().nonnegative().optional(),
    models: z.array(z.object({
        model: z.string().min(1).max(200),
        input: z.number().nonnegative(),
        output: z.number().nonnegative(),
        cacheRead: z.number().nonnegative(),
        cacheWrite: z.number().nonnegative(),
        costUsd: z.number().nonnegative(),
    })).optional(),
}).optional();
/** An agent token outlives its run only until its timeout. */
const MAX_AGENT_MINUTES = 24 * 60;
/** Notifications one dispatcher may send in an hour. */
const EVENTS_PER_HOUR = 60;
/** Revoked and expired agent tokens are kept this long, for the log's sake, then deleted. */
const KEEP_OLD_TOKENS_DAYS = 7;

/**
 * The queue, and the runs on its tickets. For dispatchers, and the owner. Only the dispatcher that holds a
 * ticket ends or extends its run, gets agent tokens for it, and revokes them: core and these routes check it.
 */
export function registerDispatch(app: App, context: Context): void {
    app.openapi(route({
        method: 'post', path: '/dispatch/pop', roles,
        summary: 'Take the next ticket, so nobody else gets it. Several boards are one queue. null if there is none, or enough are taken',
        request: body(z.object({ boards: z.array(z.string()).min(1), statuses: z.array(z.string()).optional(), maxTaken: z.int().positive().optional() })),
        response: TicketSummarySchema.nullable(),
    }), async (c) => {
        const { boards, ...options } = c.req.valid('json');
        const popped = await (await context.current(c.get('caller'))).pop(boards, options);

        return c.json(popped === undefined ? null : summary(popped), 200);
    });

    /** A route on one ticket that returns it afterwards. */
    const action = <S extends z.ZodObject>(path: string, summaryText: string, schema: S, run: (kanban: Kanban, id: string, input: z.infer<S>) => Promise<TicketView>) => {
        app.openapi(route({
            method: 'post', path: `/dispatch/tickets/{id}/${path}`, roles, summary: summaryText,
            request: { params: ticket, ...body(schema) },
            response: TicketSummarySchema,
        }), async (c) => {
            // validated by the route; its generic schema hides the types from valid()
            const valid = c.req.valid.bind(c.req) as unknown as (target: 'param' | 'json') => unknown;
            const { id } = valid('param') as { id: string };

            return c.json(summary(await run(await context.current(c.get('caller')), id, valid('json') as z.infer<S>)), 200);
        });
    };

    const none = z.object({});

    action('hold', 'Keep a taken ticket out of the queue until commit or abort. Moves made meanwhile are only recorded. Only this token ends the hold',
        z.object({
            by: z.string().min(1).max(200),
            run: z.object({
                id: z.uuid(),
                agent: z.string().min(1).max(64).optional(),
                model: z.string().min(1).max(200).optional(),
                attempt: z.int().positive().optional(),
            }).optional(),
        }), (kanban, id, { by, run }) => kanban.hold(id, by, run));
    action('heartbeat', 'Show that work on the ticket is still going, and restart its stale clock',
        none, (kanban, id) => kanban.heartbeat(id));
    action('commit', "End the hold, and apply the move made while it was held. Revokes the run's agent tokens",
        z.object({ usage }), (kanban, id, { usage }) => kanban.commit(id, usage));
    action('abort', "End the hold, discard the move made while it was held, and put the ticket back in the queue. Revokes the run's agent tokens",
        z.object({ reason: z.string(), outcome: z.enum(RUN_OUTCOMES).optional(), usage }),
        (kanban, id, { reason, outcome, usage }) => kanban.abort(id, reason, { outcome, usage }));
    action('release', 'Put a taken ticket back in the queue',
        none, (kanban, id) => kanban.release(id));
    action('delay', 'Keep the ticket out of the queue for this long from now. 0 ends the wait',
        z.object({ minutes: z.int().min(0).max(525_600) }), (kanban, id, { minutes }) => kanban.delay(id, minutes));
    action('assign', 'Replace who works on the ticket next',
        z.object({ assignees: z.array(z.string()) }), (kanban, id, { assignees }) => kanban.assign(id, assignees));
    action('block', 'Block the ticket on another ticket, or on a reason for the owner',
        z.object({ ticket: z.string().optional(), reason: z.string().optional() }), (kanban, id, by) => kanban.block(id, by));

    app.openapi(route({
        method: 'post', path: '/dispatch/events', roles,
        summary: "Tell people about something, such as a run that failed. It goes to every notification sink that takes its level, with the sender's name in front. The same key is sent at most once an hour, and a sender at most 60 an hour",
        request: body(z.object({
            level: z.enum(LEVELS),
            message: z.string().min(1).max(2000),
            ticket: z.string().max(64).optional(),
            key: z.string().min(1).max(200).optional().openapi({ description: 'Defaults to the sender and the message' }),
        })),
        response: z.object({ added: z.boolean() }),
    }), async (c) => {
        const { level, message, ticket: id, key } = c.req.valid('json');
        const caller = c.get('caller');

        if (id !== undefined) {
            // a real ticket, so a notification can't point at one that isn't there, on this dispatcher's boards
            const { ticket } = await (await context.current()).ticket(id);
            checkBoard(caller, ticket.board, `send notifications about ${id}`);
        }

        const at = new Date().toISOString();
        const added = await context.storage.transaction(async (tx) => {
            const sent = await tx.outbox.count(`event:${caller.name}:`, new Date(Date.now() - 3_600_000).toISOString());

            if (sent >= EVENTS_PER_HOUR) {
                throw new RateLimitedError(`${caller.name} sent ${sent} notifications in the last hour, and the most is ${EVENTS_PER_HOUR}`);
            }

            return tx.outbox.add({
                key: key === undefined ? messageKey(caller.name, message) : `event:${caller.name}:${key}`,
                level,
                // so it can't pass for one of the server's own
                message: `[${caller.name}] ${message}`,
                ticket: id,
            }, at);
        });

        return c.json({ added }, 200);
    });

    app.openapi(route({
        method: 'post', path: '/dispatch/agent-tokens', roles, status: 201,
        summary: 'A token for the agent of the run that holds a ticket. It may change only that ticket while the run holds it, and the tickets it creates. Revoked by commit and abort',
        request: body(z.object({ ticket: z.string(), name: plain, minutes: z.int().positive().max(MAX_AGENT_MINUTES) })),
        response: NewTokenSchema,
    }), async (c) => {
        const caller = c.get('caller');
        const { ticket: id, name, minutes } = c.req.valid('json');
        const { ticket: held } = await (await context.current()).ticket(id);
        checkBoard(caller, held.board, `get agent tokens for ${id}`);

        if (held.hold === null) {
            throw new ConflictError(`${id} is not held, so it has no run to give a token to`);
        }

        if (caller.role !== 'human' && held.hold.token !== undefined && held.hold.token !== caller.id) {
            throw new ForbiddenError(`${id} is held by another dispatcher's run (${held.hold.by})`);
        }

        // the scope's run is the hold's, so an agent's log entries can't name another run. The name shows the run's first 8
        // characters. Bound to this hold: once it ends, the token can't change the ticket even before it is revoked.
        // Limited to the dispatcher's boards, so its agents can't reach further than it can
        // a hold from before runs were recorded has no run
        const run = held.hold.run ?? '';
        const created = await createToken(context.storage, {
            name: `${name} (${id} ${run.slice(0, 8)})`, role: 'agent', scope: { ticket: id, agent: name, run, holdAt: held.hold.at },
            boards: caller.role === 'dispatcher' ? caller.boards : null, createdBy: caller.name, minutes,
        });
        await context.storage.transaction((tx) => tx.tokens.prune(new Date(Date.now() - KEEP_OLD_TOKENS_DAYS * 24 * 3_600_000).toISOString()));

        return c.json(created, 201);
    });

    app.openapi(route({
        method: 'delete', path: '/dispatch/agent-tokens/{tokenId}', roles, summary: 'Revoke an agent token that this dispatcher created',
        request: { params: z.object({ tokenId: z.string() }) },
        response: z.object({ revoked: z.boolean() }),
    }), async (c) => {
        const caller = c.get('caller');
        const { tokenId } = c.req.valid('param');
        const at = new Date().toISOString();
        const revoked = await context.storage.transaction(async (tx) => {
            const found = await tx.tokens.byId(tokenId);

            if (found === undefined || found.role !== 'agent') {
                throw new NotFoundError(`No agent token ${tokenId}`);
            }

            if (caller.role !== 'human' && found.createdBy !== caller.name) {
                throw new ForbiddenError(`${caller.name} didn't create agent token ${tokenId}`);
            }

            return tx.tokens.revoke(tokenId, at);
        });

        return c.json({ revoked }, 200);
    });
}
