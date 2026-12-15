import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Role, Storage, TokenRecord, TokenScope } from '@kanban-agents/core';
import { UnauthorizedError } from './errors.js';

/** Who is calling, from their token. */
export type Caller = { id: string; name: string; role: Role; scope: TokenScope | null; boards: string[] | null };

const PREFIX = 'kanban_';

export function hashSecret(token: string): string {
    return createHash('sha256').update(token).digest('hex');
}

/** Creates a token and returns it with its secret, which is shown once and only kept as a hash. */
export async function createToken(
    storage: Storage,
    { name, role, scope = null, boards = null, createdBy = null, minutes }: {
        name: string; role: Role; scope?: TokenScope | null; boards?: string[] | null; createdBy?: string | null; minutes?: number | undefined;
    },
): Promise<TokenRecord & { token: string }> {
    const token = `${PREFIX}${randomBytes(32).toString('base64url')}`;
    const now = Date.now();
    const record: TokenRecord = {
        id: randomUUID(),
        name,
        role,
        scope,
        boards,
        createdBy,
        createdAt: new Date(now).toISOString(),
        expiresAt: minutes === undefined ? null : new Date(now + minutes * 60_000).toISOString(),
        revokedAt: null,
        lastSeenAt: null,
    };

    await storage.transaction((tx) => tx.tokens.insert(record, hashSecret(token)));

    return { ...record, token };
}

/** The caller of a request with this Authorization header. */
export async function authenticate(storage: Storage, header: string | undefined): Promise<Caller> {
    const token = /^Bearer (\S+)$/.exec(header ?? '')?.[1];

    if (token === undefined) {
        throw new UnauthorizedError('Give a token as "Authorization: Bearer <token>"');
    }

    const found = await storage.transaction((tx) => tx.tokens.bySecret(hashSecret(token)), { readonly: true });

    if (found === undefined || found.revokedAt !== null) {
        throw new UnauthorizedError('The token is unknown or revoked');
    }

    if (found.expiresAt !== null && Date.parse(found.expiresAt) <= Date.now()) {
        throw new UnauthorizedError(`The token expired at ${found.expiresAt}`);
    }

    return { id: found.id, name: found.name, role: found.role, scope: found.scope, boards: found.boards };
}
