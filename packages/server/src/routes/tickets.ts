import { z } from '@hono/zod-openapi';
import { allow } from '../auth.js';
import { route, type App, type Context } from '../app.js';
import { AttachmentSchema, summary, TicketSummarySchema } from '../schemas.js';

const ticket = z.object({ id: z.string().openapi({ example: 'DEV-12' }) });
const body = <T extends z.ZodType>(schema: T) => ({ body: { content: { 'application/json': { schema } }, required: true } });
const assignees = z.array(z.string()).optional();
const delayMinutes = z.int().min(0).optional();

/**
 * Changes to tickets. The owner changes any ticket. An agent changes its own ticket, and the ones it created
 * with its token. Dispatchers create tickets and comment, and do the rest through /dispatch.
 */
export function registerTickets(app: App, context: Context): void {
    app.openapi(route({
        method: 'post', path: '/tickets', roles: ['human', 'dispatcher', 'agent'], summary: 'Create a ticket', status: 201,
        request: body(z.object({
            board: z.string(),
            title: z.string(),
            priority: z.int().positive(),
            status: z.string().optional(),
            tags: z.record(z.string(), z.string()).optional(),
            assignees,
            delayMinutes,
            content: z.string().optional(),
        })),
        response: TicketSummarySchema,
    }), async (c) => {
        const { board, ...fields } = c.req.valid('json');
        const created = await (await context.current()).createTicket(board, { ...fields, author: c.get('caller').name });

        return c.json(summary(created), 201);
    });

    app.openapi(route({
        method: 'post', path: '/tickets/{id}/comments', roles: ['human', 'dispatcher', 'agent'], summary: 'Add a comment to the log, on any ticket',
        request: { params: ticket, ...body(z.object({ comment: z.string() })) },
        response: TicketSummarySchema,
    }), async (c) => {
        const commented = await (await context.current()).comment(c.req.valid('param').id, c.get('caller').name, c.req.valid('json').comment);
        return c.json(summary(commented), 200);
    });

    app.openapi(route({
        method: 'patch', path: '/tickets/{id}', roles: ['human', 'agent'], summary: 'Change a ticket. Only the fields given change. delayMinutes 0 ends a wait',
        request: {
            params: ticket,
            ...body(z.object({ title: z.string().optional(), priority: z.int().positive().optional(), assignees, delayMinutes, content: z.string().optional() })),
        },
        response: TicketSummarySchema,
    }), async (c) => {
        const { id } = c.req.valid('param');
        const kanban = await context.mayChange(c.get('caller'), id);

        return c.json(summary(await kanban.update(id, c.req.valid('json'))), 200);
    });

    app.openapi(route({
        method: 'put', path: '/tickets/{id}/tags/{name}', roles: ['human', 'agent'],
        summary: 'Add a tag. Fails if the ticket has one with that name already, unless overwrite is set',
        request: { params: ticket.extend({ name: z.string() }), ...body(z.object({ value: z.string(), overwrite: z.boolean().optional() })) },
        response: TicketSummarySchema,
    }), async (c) => {
        const { id, name } = c.req.valid('param');
        const { value, overwrite } = c.req.valid('json');
        const kanban = await context.mayChange(c.get('caller'), id);

        return c.json(summary(await kanban.addTag(id, name, value, { overwrite })), 200);
    });

    app.openapi(route({
        method: 'delete', path: '/tickets/{id}/tags/{name}', roles: ['human', 'agent'], summary: 'Remove a tag',
        request: { params: ticket.extend({ name: z.string() }) },
        response: TicketSummarySchema,
    }), async (c) => {
        const { id, name } = c.req.valid('param');
        const kanban = await context.mayChange(c.get('caller'), id);

        return c.json(summary(await kanban.removeTag(id, name)), 200);
    });

    app.openapi(route({
        method: 'put', path: '/tickets/{id}/attachments/{name}', roles: ['human', 'agent'],
        summary: 'Add an attachment, or replace the one with that name. Encode / in the name as %2F',
        request: {
            params: ticket.extend({ name: z.string() }),
            body: { content: { 'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) } }, required: true },
        },
        response: AttachmentSchema,
    }), async (c) => {
        const { id, name } = c.req.valid('param');
        const kanban = await context.mayChange(c.get('caller'), id);

        return c.json(await kanban.attach(id, name, new Uint8Array(await c.req.arrayBuffer())), 200);
    });

    app.openapi(route({
        method: 'delete', path: '/tickets/{id}/attachments/{name}', roles: ['human', 'agent'],
        summary: 'Remove an attachment. Returns the ones left',
        request: { params: ticket.extend({ name: z.string() }) },
        response: z.array(AttachmentSchema),
    }), async (c) => {
        const { id, name } = c.req.valid('param');
        const kanban = await context.mayChange(c.get('caller'), id);
        await kanban.detach(id, name);

        return c.json(await kanban.attachments(id), 200);
    });

    app.openapi(route({
        method: 'post', path: '/tickets/{id}/move', roles: ['human', 'agent'],
        summary: 'Move a ticket along an edge. Recorded as pending while it is held. Only the owner moves it out of a status where people decide',
        request: {
            params: ticket,
            ...body(z.object({
                to: z.string(),
                from: z.string().optional().openapi({ description: 'Fail with 409 unless the ticket is still in this status' }),
                assignees,
                take: z.boolean().optional(),
                delayMinutes,
                comment: z.string().optional(),
            })),
        },
        response: TicketSummarySchema,
    }), async (c) => {
        const { id } = c.req.valid('param');
        const { to, ...options } = c.req.valid('json');
        const caller = c.get('caller');
        const kanban = await context.mayChange(caller, id);

        return c.json(summary(await kanban.move(id, to, { ...options, author: caller.name, owner: caller.role === 'human' })), 200);
    });

    app.openapi(route({
        method: 'post', path: '/tickets/{id}/block', roles: ['human', 'agent'],
        summary: 'Keep a ticket out of the queue until another ticket is finished, or, with a reason, until the owner unblocks it',
        request: { params: ticket, ...body(z.object({ ticket: z.string().optional(), reason: z.string().optional() })) },
        response: TicketSummarySchema,
    }), async (c) => {
        const { id } = c.req.valid('param');
        const caller = c.get('caller');
        const kanban = await context.mayChange(caller, id);

        return c.json(summary(await kanban.block(id, c.req.valid('json'), caller.name)), 200);
    });

    app.openapi(route({
        method: 'post', path: '/tickets/{id}/unblock', roles: ['human', 'agent'],
        summary: 'Remove the blocker by a ticket, or without one, the blockers that are reasons. Only the owner lifts reasons',
        request: { params: ticket, ...body(z.object({ ticket: z.string().optional() })) },
        response: TicketSummarySchema,
    }), async (c) => {
        const { id } = c.req.valid('param');
        const caller = c.get('caller');
        const kanban = await context.mayChange(caller, id);
        allow(caller, 'human', 'agent');

        return c.json(summary(await kanban.unblock(id, c.req.valid('json').ticket, caller.name, { owner: caller.role === 'human' })), 200);
    });
}
