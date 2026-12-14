import { clientSettings, KanbanClient } from '@kanban-agents/client';

/** Runs fn with a client for KANBAN_URL and KANBAN_TOKEN, or ~/.config/kanban/client.json. */
export async function withClient<T>(fn: (client: KanbanClient) => Promise<T>): Promise<T> {
    return fn(new KanbanClient(clientSettings()));
}
