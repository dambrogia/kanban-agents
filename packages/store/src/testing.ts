import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { PostgresStorage } from './postgres/storage.js';

/** A postgres for tests: its admin URL, the migrated template database of this run, and stop. */
export type TestPostgres = { url: string; template: string; stop(): Promise<void> };

/**
 * The postgres at KANBAN_TEST_POSTGRES_URL, whose user may create databases, or else one started for the tests
 * from the embedded-postgres package, in a temporary folder that stop removes. Either way, a template database
 * with the migrations applied is made, so each test's database is a quick copy. The template has a name of its
 * own, so test runs that share one postgres don't remove each other's.
 */
export async function startTestPostgres(): Promise<TestPostgres> {
    const given = process.env.KANBAN_TEST_POSTGRES_URL;
    const template = `kanban_test_template_${randomBytes(6).toString('hex')}`;
    let server: { url: string; stop(): Promise<void> };

    if (given !== undefined && given !== '') {
        server = { url: given, stop: () => admin(given, (sql) => sql.unsafe(`DROP DATABASE IF EXISTS ${template} WITH (FORCE)`)) };
    } else {
        // a dev dependency, only loaded here
        const { default: EmbeddedPostgres } = await import('embedded-postgres');
        const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-postgres-'));
        const port = await freePort();
        const embedded = new EmbeddedPostgres({
            databaseDir: join(dir, 'data'),
            user: 'kanban',
            password: 'kanban',
            port,
            persistent: false,
            // a locale that doesn't sort byte-wise, as many real databases have, so the tests show the store doesn't depend on it
            initdbFlags: ['--locale-provider=icu', '--icu-locale=en', '--locale=C.UTF-8'],
            // fast and throwaway, with room for the race tests' processes
            postgresFlags: ['-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off', '-c', 'max_connections=500'],
            onLog: () => {},
            onError: () => {},
        });

        await embedded.initialise();
        await embedded.start();
        server = {
            url: `postgres://kanban:kanban@127.0.0.1:${port}/postgres`,
            stop: async () => {
                await embedded.stop();
                fs.rmSync(dir, { recursive: true, force: true });
            },
        };
    }

    await admin(server.url, (sql) => sql.unsafe(`CREATE DATABASE ${template}`));
    // applies the migrations
    const storage = new PostgresStorage(withDatabase(server.url, template));
    await storage.transaction(async () => {}, { readonly: true });
    await storage.close();

    return { ...server, template };
}

/** A new, migrated database on the test postgres, copied from its template, which drop removes. */
export async function createTestDatabase({ url, template }: Pick<TestPostgres, 'url' | 'template'>): Promise<{ url: string; drop(): Promise<void> }> {
    const name = `kanban_test_${randomBytes(6).toString('hex')}`;

    await admin(url, (sql) => sql.unsafe(`CREATE DATABASE ${name} TEMPLATE ${template}`));

    return {
        url: withDatabase(url, name),
        drop: () => admin(url, (sql) => sql.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)),
    };
}

async function admin(url: string, work: (sql: postgres.Sql) => Promise<unknown>): Promise<void> {
    const sql = postgres(url, { max: 1, onnotice: () => {} });

    try {
        await work(sql);
    } finally {
        await sql.end();
    }
}

function withDatabase(url: string, database: string): string {
    const parsed = new URL(url);
    parsed.pathname = `/${database}`;
    return parsed.toString();
}

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address() as { port: number };
            server.close(() => resolve(port));
        });
    });
}
