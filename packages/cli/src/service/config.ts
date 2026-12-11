import { readFileSync } from 'node:fs';
import { z } from 'zod';

const text = z.string().trim().min(1);
const id = z.strictObject({ id: text, label: text });

const column = id.extend({
    start: z.exactOptional(z.boolean()),
    end: z.exactOptional(z.boolean()),
    statuses: z.record(z.string(), id.extend({ edges: z.array(text) })),
});

const board = id.extend({
    columns: z.record(z.string(), column),
});

const kanbanConfig = z.strictObject({
    statuses: z.array(text),
    root: text,
    fileType: text,
    boards: z.record(z.string(), board),
});

export type KanbanConfig = z.infer<typeof kanbanConfig>;

export function config(file: string): KanbanConfig {
    const contents = readFileSync(file, 'utf8');

    try {
        return validateConfig(JSON.parse(contents));
    } catch (error) {
        const message = error instanceof z.ZodError ? z.prettifyError(error) : String(error);
        throw new Error(`Invalid config file ${file}:\n${message}`, { cause: error });
    }
}

export function validateConfig(config: unknown): KanbanConfig {
    return kanbanConfig.parse(config);
}
