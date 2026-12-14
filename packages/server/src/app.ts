import { createRoute, OpenAPIHono, z, type RouteConfig } from '@hono/zod-openapi';
import { ForbiddenError, Kanban, validateConfig, type KanbanConfig, type Role, type Storage } from '@kanban-agents/core';
import { authenticate, type Caller } from './auth.js';
import { NoConfigError, toHttp } from './errors.js';
import { registerAdmin } from './routes/admin.js';
import { registerDispatch } from './routes/dispatch.js';
import { registerRead } from './routes/read.js';
import { registerTickets } from './routes/tickets.js';
import { ErrorSchema } from './schemas.js';

export type Env = { Variables: { caller: Caller } };
export type App = OpenAPIHono<Env>;

/** What the routes share: the store, and the operations under the current board config. */
export class Context {
    private kanban: Kanban | undefined;
    private loaded = false;

    constructor(public readonly storage: Storage) {}

    /** Fails with 503 until a board config is applied. */
    async current(): Promise<Kanban> {
        if (! this.loaded) {
            const applied = await this.storage.transaction((tx) => tx.configs.current(), { readonly: true });
            this.kanban = applied && new Kanban(this.storage, validateConfig(applied.config));
            this.loaded = true;
        }

        if (this.kanban === undefined) {
            throw new NoConfigError('No board config is applied yet. Apply one with kanban config apply');
        }

        return this.kanban;
    }

    use(config: KanbanConfig): void {
        this.kanban = new Kanban(this.storage, config);
        this.loaded = true;
    }

    /**
     * Fails unless the caller may change this ticket: the owner any ticket, an agent its own ticket and the
     * tickets it created. Dispatchers have their own routes.
     */
    async mayChange(caller: Caller, id: string): Promise<Kanban> {
        const kanban = await this.current();

        if (caller.role === 'human' || (caller.role === 'agent' && caller.scope?.ticket === id)) {
            return kanban;
        }

        if (caller.role === 'agent' && (await kanban.ticket(id)).ticket.createdBy === caller.name) {
            return kanban;
        }

        throw new ForbiddenError(caller.role === 'agent'
            ? `${caller.name} works on ${caller.scope?.ticket}, so it can't change ${id}`
            : `${caller.name} is a dispatcher, which changes tickets through the /dispatch routes`);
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
    503: json(ErrorSchema, 'No board config is applied yet'),
} as const;

/**
 * An OpenAPI route that answers JSON, or with responseType, markdown or a file. Its tags are the roles that may
 * call it, which the handler checks.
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
        request: (spec.request ?? {}) as R,
        responses: { [spec.status ?? 200]: ok, ...errors } as Record<Code, typeof ok> & typeof errors,
    });
}

/** Splits a comma-separated query value. */
export const list = (value: string | undefined) => value?.split(',').map((item) => item.trim()).filter((item) => item !== '');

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
        return c.json(body, status);
    });

    app.get('/health', (c) => c.json({ ok: true }));
    app.openAPIRegistry.registerComponent('securitySchemes', 'token', { type: 'http', scheme: 'bearer' });
    app.doc31('/openapi.json', openApiInfo);

    app.use('*', async (c, next) => {
        if (c.req.path !== '/health' && c.req.path !== '/openapi.json') {
            c.set('caller', await authenticate(storage, c.req.header('Authorization')));
        }

        await next();
    });

    registerRead(app, context);
    registerTickets(app, context);
    registerDispatch(app, context);
    registerAdmin(app, context);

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
