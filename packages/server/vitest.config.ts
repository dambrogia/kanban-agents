import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * The postgres tests, such as several servers on one database, start a postgres first: the one at
 * KANBAN_TEST_POSTGRES_URL, or one from the embedded-postgres package.
 */
export default defineConfig({
    resolve: {
        alias: { '#src': fileURLToPath(new URL('./src', import.meta.url)) },
    },
    test: {
        projects: [
            { extends: true, test: { name: 'server', include: ['test/**/*.test.ts'], exclude: ['test/postgres/**'] } },
            {
                extends: true,
                test: { name: 'postgres', include: ['test/postgres/**/*.test.ts'], globalSetup: ['test/support/postgres.ts'], hookTimeout: 60_000 },
            },
        ],
    },
});
