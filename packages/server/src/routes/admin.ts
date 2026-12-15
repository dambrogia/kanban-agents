import { z } from '@hono/zod-openapi';
import { ArchivedSchema, ConfigVersionSchema, ImportedSchema, NewTokenSchema, OutboxEntrySchema, TokenSchema } from '@kanban-agents/api';
import { Board, ConfigError, InvalidError, NotFoundError, validateConfig } from '@kanban-agents/core';
import { exportArchive, importArchive } from '../archive.js';
import { createToken } from '../auth.js';
import { route, type App, type Context } from '../app.js';

const body = <T extends z.ZodType>(schema: T) => ({ body: { content: { 'application/json': { schema } }, required: true } });
const roles: 'human'[] = ['human'];

/** The board config, tokens and housekeeping. Only for the owner. */
export function registerAdmin(app: App, context: Context): void {
    app.openapi(route({
        method: 'get', path: '/admin/config', roles, summary: 'The board config that is applied, if any',
        response: ConfigVersionSchema.nullable(),
    }), async (c) => {
        return c.json(await context.storage.transaction((tx) => tx.configs.current(), { readonly: true }) ?? null, 200);
    });

    app.openapi(route({
        method: 'post', path: '/admin/config', roles,
        summary: 'Apply a board config. Refused if it is invalid, or if any ticket, archived or not, would lose its board, its prefix or its status',
        request: body(z.record(z.string(), z.unknown())),
        response: ConfigVersionSchema,
    }), async (c) => {
        const caller = c.get('caller');
        const input = c.req.valid('json');
        const config = validateConfig(input);

        // in the same transaction as the write, so no ticket can move in between. Other processes reload by version
        const applied = await context.storage.transaction(async (tx) => {
            const boards = Board.all(config);
            // archived tickets too: they stay readable, which needs their board and status. Tickets are found by prefix
            const stranded = (await tx.tickets({})).filter((ticket) => {
                const board = boards.find((candidate) => candidate.id === ticket.board);
                return board === undefined || ! board.isTicketId(ticket.id) || ! board.hasStatus(ticket.status);
            });

            if (stranded.length > 0) {
                const shown = stranded.slice(0, 10).map((ticket) => `${ticket.id} (${ticket.board}, ${ticket.status})`).join(', ');
                throw new ConfigError(
                    `The config drops the board, the prefix or the status of ${stranded.length} tickets: ${shown}. Boards keep their prefix once they have tickets`
                );
            }

            return tx.configs.add(input, caller.name, new Date().toISOString());
        });

        return c.json(applied, 200);
    });

    app.openapi(route({
        method: 'get', path: '/admin/outbox', roles, summary: 'The latest notifications, newest first, with which sinks they reached and the last error',
        request: { query: z.object({ limit: z.coerce.number().int().positive().max(500).default(50) }) },
        response: z.array(OutboxEntrySchema),
    }), async (c) => c.json(await context.storage.transaction((tx) => tx.outbox.list(c.req.valid('query').limit), { readonly: true }), 200));

    app.openapi(route({ method: 'get', path: '/admin/tokens', roles, summary: 'Every token, newest first, without secrets', response: z.array(TokenSchema) }),
        async (c) => {
                return c.json(await context.storage.transaction((tx) => tx.tokens.list(), { readonly: true }), 200);
        });

    app.openapi(route({
        method: 'post', path: '/admin/tokens', roles, status: 201,
        summary: 'Create a token for the owner or a dispatcher. The secret is only in this response. Agent tokens come from /dispatch/agent-tokens. '
            + 'boards limits a dispatcher, and the agents it starts, to changing tickets on those boards: every board when left out. Needs a board config applied',
        request: body(z.object({
            name: z.string().regex(/^[a-z][a-z0-9-]*$/, 'must be lowercase letters, digits and dashes'),
            role: z.enum(['human', 'dispatcher']),
            days: z.int().positive().max(3650).optional(),
            boards: z.array(z.string().min(1).max(64)).min(1).max(100).optional(),
        })),
        response: NewTokenSchema,
    }), async (c) => {
        const caller = c.get('caller');
        const { name, role, days, boards } = c.req.valid('json');

        if (boards !== undefined && role !== 'dispatcher') {
            throw new InvalidError('Only a dispatcher token can be limited to boards');
        }

        return c.json(await createToken(context.storage, {
            name, role, boards: boards === undefined ? null : await boardIds(context, boards), createdBy: caller.name, minutes: days === undefined ? undefined : days * 24 * 60,
        }), 201);
    });

    app.openapi(route({
        method: 'delete', path: '/admin/tokens/{tokenId}', roles, summary: 'Revoke a token',
        request: { params: z.object({ tokenId: z.string() }) },
        response: z.object({ revoked: z.boolean() }),
    }), async (c) => {
        const { tokenId } = c.req.valid('param');
        const revoked = await context.storage.transaction((tx) => tx.tokens.revoke(tokenId, new Date().toISOString()));

        if (! revoked) {
            throw new NotFoundError(`No token ${tokenId} that isn't revoked already`);
        }

        return c.json({ revoked }, 200);
    });

    app.openapi(route({
        method: 'post', path: '/admin/archive', roles,
        summary: 'Archive finished tickets without changes for this many days. All boards when none are given',
        request: body(z.object({ boards: z.array(z.string()).optional(), days: z.int().positive().max(36_500) })),
        response: z.array(ArchivedSchema),
    }), async (c) => {
        const { boards, days } = c.req.valid('json');
        const archived = await (await context.current(c.get('caller'))).archive(boards, days);

        return c.json(archived.map(({ id, updatedAt, archivedAt }) => ({ id, updatedAt, archivedAt })), 200);
    });

    app.openapi(route({
        method: 'get', path: '/admin/export', roles,
        summary: 'The whole server as a tar, as one consistent state: board configs, counters, the owner\'s and dispatchers\' tokens, '
            + 'every ticket with its markdown, attachments and log. Ends with manifest.json: an export without one was cut off',
        response: z.string().openapi({ format: 'binary' }), responseType: 'application/x-tar',
    }), async (c) => {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');

        // not JSON, which the route's typing expects
        return c.body(exportArchive(context.storage, c.get('caller').name), 200, {
            'Content-Type': 'application/x-tar',
            'Content-Disposition': `attachment; filename="kanban-${stamp}.tar"`,
        }) as never;
    });

    app.openapi(route({
        method: 'post', path: '/admin/import', roles,
        summary: 'Restore an export into an empty server, in one transaction: all of it, or nothing. Every file is checked against the manifest. '
            + 'Runs that held tickets are dropped, so dispatchers pick them up again',
        request: { body: { content: { 'application/x-tar': { schema: z.string().openapi({ format: 'binary' }) } }, required: true } },
        response: ImportedSchema,
    }), async (c) => {
        const body = c.req.raw.body;

        if (body === null) {
            throw new InvalidError('Send the export as the request body');
        }

        return c.json(await importArchive(context.storage, body), 200);
    });
}

/** The boards' IDs, found by ID or prefix in the config that is applied. Taken as they are before there is one. */
async function boardIds(context: Context, boards: string[]): Promise<string[]> {
    const applied = await context.storage.transaction((tx) => tx.configs.current(), { readonly: true });

    // without a config, a prefix such as DEV can't be told from a board's ID, so it would never match
    if (applied === undefined) {
        throw new InvalidError('No board config is applied yet, so boards can\'t be checked. Apply one with kanban config apply first');
    }

    const config = validateConfig(applied.config);

    return [...new Set(boards.map((board) => {
        try {
            return Board.find(config, board).id;
        } catch {
            throw new InvalidError(`Board ${board} is not in the config. There are: ${Board.all(config).map((found) => found.id).join(', ')}`);
        }
    }))];
}
