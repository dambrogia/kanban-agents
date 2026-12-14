import { z } from '@hono/zod-openapi';
import { Board, ConfigError, NotFoundError, validateConfig } from '@kanban-agents/core';
import { allow, createToken } from '../auth.js';
import { list, route, type App, type Context } from '../app.js';
import { ArchivedSchema, ConfigVersionSchema, NewTokenSchema, TokenSchema } from '../schemas.js';

const body = <T extends z.ZodType>(schema: T) => ({ body: { content: { 'application/json': { schema } }, required: true } });
const roles: 'human'[] = ['human'];

/** The board config, tokens and housekeeping. Only for the owner. */
export function registerAdmin(app: App, context: Context): void {
    app.openapi(route({
        method: 'get', path: '/admin/config', roles, summary: 'The board config that is applied, if any',
        response: ConfigVersionSchema.nullable(),
    }), async (c) => {
        allow(c.get('caller'), ...roles);
        return c.json(await context.storage.transaction((tx) => tx.configs.current(), { readonly: true }) ?? null, 200);
    });

    app.openapi(route({
        method: 'post', path: '/admin/config', roles,
        summary: 'Apply a board config. Refused if it is invalid, or if any unarchived ticket is on a board or in a status it drops',
        request: body(z.record(z.string(), z.unknown())),
        response: ConfigVersionSchema,
    }), async (c) => {
        const caller = c.get('caller');
        allow(caller, ...roles);
        const input = c.req.valid('json');
        const config = validateConfig(input);

        const applied = await context.storage.transaction(async (tx) => {
            const boards = Board.all(config);
            const stranded = (await tx.tickets({ archived: false })).filter((ticket) => {
                const board = boards.find((candidate) => candidate.id === ticket.board);
                return board === undefined || ! board.hasStatus(ticket.status);
            });

            if (stranded.length > 0) {
                const shown = stranded.slice(0, 10).map((ticket) => `${ticket.id} (${ticket.board}, ${ticket.status})`).join(', ');
                throw new ConfigError(`The config drops the board or status of ${stranded.length} tickets: ${shown}. Move or archive them first`);
            }

            return tx.configs.add(input, caller.name, new Date().toISOString());
        });

        context.use(config);
        return c.json(applied, 200);
    });

    app.openapi(route({ method: 'get', path: '/admin/tokens', roles, summary: 'Every token, newest first, without secrets', response: z.array(TokenSchema) }),
        async (c) => {
            allow(c.get('caller'), ...roles);
            return c.json(await context.storage.transaction((tx) => tx.tokens.list(), { readonly: true }), 200);
        });

    app.openapi(route({
        method: 'post', path: '/admin/tokens', roles, status: 201,
        summary: 'Create a token for the owner or a dispatcher. The secret is only in this response. Agent tokens come from /dispatch/agent-tokens',
        request: body(z.object({ name: z.string().regex(/^[a-z][a-z0-9-]*$/, 'must be lowercase letters, digits and dashes'), role: z.enum(['human', 'dispatcher']), days: z.int().positive().optional() })),
        response: NewTokenSchema,
    }), async (c) => {
        const caller = c.get('caller');
        allow(caller, ...roles);
        const { name, role, days } = c.req.valid('json');

        return c.json(await createToken(context.storage, { name, role, createdBy: caller.name, minutes: days === undefined ? undefined : days * 24 * 60 }), 201);
    });

    app.openapi(route({
        method: 'delete', path: '/admin/tokens/{tokenId}', roles, summary: 'Revoke a token',
        request: { params: z.object({ tokenId: z.string() }) },
        response: z.object({ revoked: z.boolean() }),
    }), async (c) => {
        allow(c.get('caller'), ...roles);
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
        request: body(z.object({ boards: z.string().optional(), days: z.int().positive() })),
        response: z.array(ArchivedSchema),
    }), async (c) => {
        allow(c.get('caller'), ...roles);
        const { boards, days } = c.req.valid('json');
        const archived = await (await context.current()).archive(list(boards), days);

        return c.json(archived.map(({ id, updatedAt, archivedAt }) => ({ id, updatedAt, archivedAt })), 200);
    });
}
