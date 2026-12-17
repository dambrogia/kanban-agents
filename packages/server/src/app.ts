import { createRoute, OpenAPIHono, z, type RouteConfig } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { ErrorSchema } from '@kanban-agents/api';
import { ForbiddenError, InvalidError, Kanban, TooLargeError, validateConfig, type Role, type Storage } from '@kanban-agents/core';
import { authenticate, type Caller } from './auth.js';
import { NoConfigError, toHttp } from './errors.js';
import { registerAdmin } from './routes/admin.js';
import { registerRuns } from './routes/runs.js';
import { registerDispatch } from './routes/dispatch.js';
import { registerRead } from './routes/read.js';
import { registerTickets } from './routes/tickets.js';

export type Env = { Variables: { caller: Caller } };
export type App = OpenAPIHono<Env>;

/** The smallest limit for a JSON body. A ticket's markdown, escaped, fits in it at the default limit. */
const JSON_LIMIT = 1024 * 1024;

/** What the routes share: the store, and the operations under the current board config. */
export class Context {
    private cached: { version: number; kanban: Kanban } | undefined;

    constructor(public readonly storage: Storage) {}

    /**
     * The operations under the config the store has now, for this caller. Another server process on the same
     * store may have applied a newer config, so the version is checked on every request, and again inside every
     * write. Fails with 503 until a config is applied.
     */
    async current(caller?: Caller): Promise<Kanban> {
        const applied = await this.storage.transaction((tx) => tx.configs.current(), { readonly: true });

        if (applied === undefined) {
            throw new NoConfigError('No board config is applied yet. Apply one with kanban config apply');
        }

        if (this.cached?.version !== applied.version) {
            this.cached = {
                version: applied.version,
                kanban: new Kanban(this.storage, validateConfig(applied.config), { configVersion: applied.version }),
            };
        }

        const { kanban } = this.cached;

        return caller === undefined ? kanban : kanban.as({ tokenId: caller.id, name: caller.name, role: caller.role, scope: caller.scope, boards: caller.boards });
    }

    /** The size limits of the current config, or the defaults before there is one. */
    async limits(): Promise<{ attachmentBytes: number; ticketBytes: number }> {
        try {
            return (await this.current()).config.limits;
        } catch {
            return { attachmentBytes: JSON_LIMIT, ticketBytes: JSON_LIMIT };
        }
    }
}

const json = (schema: z.ZodType, description: string) => ({ content: { 'application/json': { schema } }, description });

const errors = {
    400: json(ErrorSchema, 'Invalid input'),
    401: json(ErrorSchema, 'No valid token'),
    403: json(ErrorSchema, 'The role or the token does not allow it'),
    404: json(ErrorSchema, 'Not found'),
    409: json(ErrorSchema, 'Someone else changed it first, or it exists already'),
    413: json(ErrorSchema, 'Over a size limit'),
    422: json(ErrorSchema, 'The move does not fit: no edge, blocked, or the WIP limit'),
    429: json(ErrorSchema, 'Too many of these from this token for now'),
    503: json(ErrorSchema, 'No board config is applied yet'),
} as const;

/** Fails with 403 unless the caller has one of these roles. Runs before the body is read. */
const roleCheck = (roles: Role[]): MiddlewareHandler<Env> => async (c, next) => {
    const { name, role } = c.get('caller');

    if (! roles.includes(role)) {
        throw new ForbiddenError(`${name} is ${role === 'agent' ? 'an' : 'a'} ${role}, and only ${roles.join(' or ')} may do this`);
    }

    await next();
};

/**
 * An OpenAPI route that answers JSON, or with responseType, markdown or a file. Its tags are the roles that may
 * call it, and only those get past it: the tags are the one place a route's roles are written down.
 */
export function route<const R extends NonNullable<RouteConfig['request']> = {}, S extends z.ZodType = z.ZodType, const Code extends 200 | 201 = 200>(spec: {
    method: RouteConfig['method'];
    path: string;
    roles: Role[];
    summary: string;
    request?: R;
    response: S;
    responseType?: string;
    status?: Code;
}) {
    const ok = {
        content: { [spec.responseType ?? 'application/json']: { schema: spec.response } } as { 'application/json': { schema: S } },
        description: 'OK',
    };

    return createRoute({
        method: spec.method,
        path: spec.path,
        tags: spec.roles,
        summary: spec.summary,
        security: [{ token: [] }],
        middleware: [roleCheck(spec.roles)] as const,
        request: (spec.request ?? {}) as R,
        responses: { [spec.status ?? 200]: ok, ...errors } as Record<Code, typeof ok> & typeof errors,
    });
}

/** Splits a comma-separated query value. */
export const list = (value: string | undefined) => value?.split(',').map((item) => item.trim()).filter((item) => item !== '');

/** The version in an If-Match header, such as "7" or 7. */
export function ifMatch(header: string | undefined): number | undefined {
    if (header === undefined) {
        return undefined;
    }

    const version = Number(header.trim().replace(/^W\//, '').replace(/^"|"$/g, ''));

    if (! Number.isSafeInteger(version) || version < 1) {
        throw new InvalidError(`If-Match must be a ticket version, such as "7", not ${header}`);
    }

    return version;
}

export function createApp(storage: Storage): { app: App; context: Context } {
    const context = new Context(storage);
    const app: App = new OpenAPIHono<Env>({
        defaultHook: (result, c) => {
            if (! result.success) {
                return c.json({ error: 'InvalidError', message: z.prettifyError(result.error), code: 1 }, 400);
            }
        },
    });

    app.onError((error, c) => {
        const { status, body } = toHttp(error);

        if (status === 500) {
            console.error(error);
        }

        return c.json(body, status);
    });

    app.get('/health', (c) => c.json({ ok: true }));
    app.openAPIRegistry.registerComponent('securitySchemes', 'token', { type: 'http', scheme: 'bearer' });
    app.doc31('/openapi.json', openApiInfo);

    // a NUL in an ID or a name can't be stored on postgres, so neither store is asked for one
    app.use('*', async (c, next) => {
        if (/%00/i.test(c.req.url)) {
            throw new InvalidError('The URL contains a NUL character');
        }

        await next();
    });

    // when each dispatcher last called, to the minute, so a dispatcher that stopped is noticed
    const lastSeen = new Map<string, number>();

    app.use('*', async (c, next) => {
        if (c.req.path !== '/health' && c.req.path !== '/openapi.json') {
            const caller = await authenticate(storage, c.req.header('Authorization'));
            c.set('caller', caller);

            if (caller.role === 'dispatcher' && Date.now() - (lastSeen.get(caller.id) ?? 0) >= 60_000) {
                lastSeen.set(caller.id, Date.now());
                await storage.transaction((tx) => tx.tokens.seen(caller.id, new Date().toISOString()));
            }
        }

        await next();
    });

    // a body is refused while it is read, as soon as it is too large, instead of after it is all in memory
    app.use('*', async (c, next) => {
        // an import is a whole server, read as it arrives: each file in it has its own limit
        if (c.req.method === 'POST' && c.req.path === '/admin/import') {
            return next();
        }

        const attachment = c.req.method === 'PUT' && /^\/tickets\/[^/]+\/attachments\//.test(c.req.path);
        const limits = await context.limits();
        // JSON escapes each byte as at most 6 characters
        const maxSize = attachment ? limits.attachmentBytes : Math.max(JSON_LIMIT, limits.ticketBytes * 6 + 65_536);

        return bodyLimit({
            maxSize,
            onError: () => {
                throw new TooLargeError(`The request body is over ${maxSize} bytes`);
            },
        })(c, next);
    });

    registerRead(app, context);
    registerTickets(app, context);
    registerDispatch(app, context);
    registerAdmin(app, context);
    registerRuns(app, context);

    return { app, context };
}

export const openApiInfo = {
    openapi: '3.1.0',
    info: {
        title: 'kanban-agents',
        version: '1',
        description: 'Boards and tickets for the owner (human), dispatchers and agents. Each route is tagged with the roles that may call it.',
    },
};
