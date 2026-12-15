import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Every test runs on sqlite, and again on postgres: KANBAN_TEST_STORE tells the helpers which. postgres is the one
 * at KANBAN_TEST_POSTGRES_URL, or one started from the embedded-postgres package.
 */
export default defineConfig({
    resolve: {
        alias: { '#src': fileURLToPath(new URL('./src', import.meta.url)) },
    },
    test: {
        projects: [
            { extends: true, test: { name: 'sqlite', include: ['test/**/*.test.ts'], env: { KANBAN_TEST_STORE: 'sqlite' } } },
            {
                extends: true,
                test: {
                    name: 'postgres',
                    include: ['test/**/*.test.ts'],
                    exclude: ['test/snippet.test.ts'],
                    env: { KANBAN_TEST_STORE: 'postgres' },
                    globalSetup: ['test/support/postgres.ts'],
                    hookTimeout: 60_000,
                },
            },
        ],
    },
});
