import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
    resolve: {
        alias: { '#src': fileURLToPath(new URL('./src', import.meta.url)) },
    },
    test: {
        include: ['test/**/*.test.ts'],
        // every test runs the kanban CLI dozens of times, as separate processes
        testTimeout: 20_000,
    },
});
