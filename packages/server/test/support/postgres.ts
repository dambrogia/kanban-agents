import type { TestProject } from 'vitest/node';
import { startTestPostgres } from '@kanban-agents/store/testing';

declare module 'vitest' {
    export interface ProvidedContext {
        /** The test postgres's admin URL and template, for createTestDatabase. */
        postgres: { url: string; template: string };
    }
}

/** The postgres project's global setup: one postgres for every test file, stopped at the end. */
export default async function setup(project: TestProject) {
    const postgres = await startTestPostgres();
    project.provide('postgres', { url: postgres.url, template: postgres.template });

    return () => postgres.stop();
}
