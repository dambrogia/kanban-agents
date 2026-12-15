import { z } from '@hono/zod-openapi';
import { InvalidError, TAG_PART } from '@kanban-agents/core';
import { list, route, type App, type Context } from '../app.js';
import {
    ActivitySchema, AttachmentSchema, BlockedSchema, BoardSchema, CallerSchema, ColumnSchema, HealthSchema, LogEntrySchema,
    SearchResultSchema, StaleSchema, StatusSchema, TicketDetailsSchema, TicketSummarySchema,
} from '@kanban-agents/api';
import { details, summary } from '../present.js';

const ALL = ['human', 'dispatcher', 'agent'] as const;
const roles = [...ALL];

const board = z.object({ board: z.string().openapi({ description: 'Board ID or prefix', example: 'DEV' }) });
const ticket = z.object({ id: z.string().openapi({ example: 'DEV-12' }) });
const count = (fallback: number) => z.coerce.number().int().positive().default(fallback);
const optionalCount = () => z.coerce.number().int().positive().optional();

/** Routes every role may call. They only read. */
export function registerRead(app: App, context: Context): void {
    app.openapi(route({ method: 'get', path: '/whoami', roles, summary: 'The caller of this token', response: CallerSchema }), (c) => {
        const { name, role, scope, boards } = c.get('caller');
        return c.json({ name, role, scope, boards }, 200);
    });

    app.openapi(route({
        method: 'get', path: '/limits', roles, summary: 'The size limits in bytes: the markdown, one attachment, and all of a ticket\'s attachments',
        response: z.object({ ticketBytes: z.int(), attachmentBytes: z.int(), ticketAttachmentBytes: z.int() }),
    }), async (c) => c.json((await context.current()).config.limits, 200));

    app.openapi(route({ method: 'get', path: '/boards', roles, summary: 'The boards, and how much work is in progress on each', response: z.array(BoardSchema) }),
        async (c) => c.json(await (await context.current()).boardSummaries(), 200));

    app.openapi(route({ method: 'get', path: '/boards/{board}', roles, summary: 'One board', request: { params: board }, response: BoardSchema }),
        async (c) => {
            const kanban = await context.current();
            const { id } = kanban.board(c.req.valid('param').board);
            return c.json((await kanban.boardSummaries()).find((found) => found.id === id)!, 200);
        });

    app.openapi(route({
        method: 'get', path: '/boards/{board}/statuses', roles, summary: 'The statuses, where a ticket can move from each, and when to choose it',
        request: { params: board, query: z.object({ column: z.string().optional() }) },
        response: z.array(StatusSchema),
    }), async (c) => {
        const kanban = await context.current();

        return c.json(kanban.board(c.req.valid('param').board).statuses(c.req.valid('query').column).map((status) => ({
            id: status.id,
            label: status.label,
            column: status.column.id,
            start: status.column.start,
            end: status.column.end,
            staleAfterMinutes: status.staleAfterMinutes,
            takenStaleAfterMinutes: status.takenStaleAfterMinutes,
            queued: status.queued,
            loopingAfterVisits: status.loopingAfterVisits ?? null,
            delayMinutes: status.delayMinutes ?? null,
            edges: { ...status.edges },
        })), 200);
    });

    app.openapi(route({
        method: 'get', path: '/boards/{board}/columns', roles, summary: 'The tickets in each column',
        request: { params: board, query: z.object({ tags: z.string().optional().openapi({ description: 'name:value pairs, separated by commas. Only tickets with all of them' }) }) },
        response: z.array(ColumnSchema),
    }), async (c) => {
        const tags = parseTags(c.req.valid('query').tags);
        const columns = await (await context.current()).columns(c.req.valid('param').board, { tags });

        return c.json(columns.map(({ column, tickets }) => ({
            id: column.id, label: column.label, start: column.start, end: column.end, total: tickets.length, tickets: tickets.map(summary),
        })), 200);
    });

    app.openapi(route({
        method: 'get', path: '/boards/{board}/activity', roles, summary: 'The latest takes, moves and releases, newest last',
        request: { params: board, query: z.object({ last: count(20), minutes: optionalCount() }) },
        response: z.array(ActivitySchema),
    }), async (c) => {
        const { last, minutes } = c.req.valid('query');
        const since = minutes === undefined ? undefined : new Date(Date.now() - minutes * 60_000);

        return c.json(await (await context.current()).activity(c.req.valid('param').board, { last, since }), 200);
    });

    app.openapi(route({
        method: 'get', path: '/boards/{board}/health', roles, summary: 'Whether work gets done, with the numbers behind it',
        request: {
            params: board,
            query: z.object({ minutes: count(60), minPulled: z.coerce.number().int().min(0).default(1), minTaken: optionalCount() }),
        },
        response: HealthSchema,
    }), async (c) => c.json(await (await context.current()).health(c.req.valid('param').board, c.req.valid('query')), 200));

    app.openapi(route({
        method: 'get', path: '/boards/{board}/blocked', roles, summary: 'The blocked tickets, and what blocks them',
        request: { params: board }, response: z.array(BlockedSchema),
    }), async (c) => {
        const blocked = await (await context.current()).blocked(c.req.valid('param').board);

        return c.json(blocked.map(({ ticket: { id }, blockers }) => ({ id, blockedBy: blockers.filter((blocker) => blocker.blocking) })), 200);
    });

    app.openapi(route({
        method: 'get', path: '/boards/{board}/stale', roles, summary: 'Tickets without activity for too long, longest idle first',
        request: { params: board }, response: z.array(StaleSchema),
    }), async (c) => {
        const stale = await (await context.current()).stale(c.req.valid('param').board);

        return c.json(stale.map(({ ticket, idleMinutes, limitMinutes }) => ({
            id: ticket.id,
            title: ticket.title,
            status: ticket.status,
            assignees: ticket.assignees,
            takenAt: ticket.takenAt,
            idleMinutes: Math.floor(idleMinutes),
            limitMinutes,
        })), 200);
    });

    app.openapi(route({
        method: 'get', path: '/peek', roles, summary: 'The next tickets to work on, without taking them. Several boards are one queue',
        request: { query: z.object({ boards: z.string().openapi({ example: 'DEV,OPS' }), statuses: z.string().optional(), count: count(1) }) },
        response: z.array(TicketSummarySchema),
    }), async (c) => {
        const { boards, statuses, count: wanted } = c.req.valid('query');
        const tickets = await (await context.current()).peek(list(boards) ?? [], { statuses: list(statuses), count: wanted });

        return c.json(tickets.map(summary), 200);
    });

    app.openapi(route({
        method: 'get', path: '/tickets/{id}', roles, summary: 'Everything about a ticket but its markdown: blockers, edges, attachments and the log',
        request: { params: ticket }, response: TicketDetailsSchema,
    }), async (c) => {
        const { view, attachments, log } = await (await context.current()).details(c.req.valid('param').id);
        // the version, for If-Match on the next write
        c.header('ETag', `"${view.ticket.version}"`);

        return c.json(details(view, attachments, log), 200);
    });

    app.openapi(route({
        method: 'get', path: '/tickets/{id}/content', roles, summary: "The ticket's markdown",
        request: { params: ticket }, response: z.string(), responseType: 'text/markdown',
    }), async (c) => {
        const { ticket: found } = await (await context.current()).ticket(c.req.valid('param').id);
        // not JSON, which the route's typing expects
        return c.body(found.content, 200, { 'Content-Type': 'text/markdown; charset=utf-8', ETag: `"${found.version}"` }) as never;
    });

    app.openapi(route({
        method: 'get', path: '/tickets/{id}/log', roles, summary: "The ticket's log, oldest first",
        request: { params: ticket }, response: z.array(LogEntrySchema),
    }), async (c) => c.json(await (await context.current()).log(c.req.valid('param').id), 200));

    app.openapi(route({
        method: 'get', path: '/tickets/{id}/attachments', roles, summary: "The ticket's attachments",
        request: { params: ticket }, response: z.array(AttachmentSchema),
    }), async (c) => c.json(await (await context.current()).attachments(c.req.valid('param').id), 200));

    app.openapi(route({
        method: 'get', path: '/tickets/{id}/attachments/{name}', roles, summary: 'One attachment. Encode / in the name as %2F',
        request: { params: ticket.extend({ name: z.string() }) },
        response: z.string().openapi({ format: 'binary' }), responseType: 'application/octet-stream',
    }), async (c) => {
        const { id, name } = c.req.valid('param');
        const { info, bytes, version } = await (await context.current()).attachment(id, name);

        return c.body(new Uint8Array(bytes), 200, {
            'Content-Type': info.isText ? 'text/plain; charset=utf-8' : 'application/octet-stream',
            'X-Sha256': info.sha256,
            // the ticket's version: attachments are versioned with their ticket
            ETag: `"${version}"`,
        }) as never;
    });

    app.openapi(route({
        method: 'get', path: '/search', roles,
        summary: 'Tickets with every word and "phrase", and none of the -words, in their title, markdown, tags or text attachments. Best first',
        request: {
            query: z.object({
                q: z.string(),
                boards: z.string().optional(),
                archived: z.enum(['true', 'false']).default('true'),
                limit: count(20),
            }),
        },
        response: SearchResultSchema,
    }), async (c) => {
        const { q, boards, archived, limit } = c.req.valid('query');
        return c.json(await (await context.current()).search(q, { boards: list(boards), archived: archived === 'true', limit }), 200);
    });
}

/** name:value pairs separated by commas. */
export function parseTags(value: string | undefined): Record<string, string> | undefined {
    if (value === undefined) {
        return undefined;
    }

    return Object.fromEntries((list(value) ?? []).map((pair) => {
        const [name, tag, ...rest] = pair.split(':');

        if (rest.length > 0 || ! TAG_PART.test(name ?? '') || ! TAG_PART.test(tag ?? '')) {
            throw new InvalidError(`"${pair}" must be name:value`);
        }

        return [name!, tag!];
    }));
}
