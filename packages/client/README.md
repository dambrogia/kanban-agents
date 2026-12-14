# @kanban-agents/client

A typed client for the kanban HTTP API, used by the `kanban` CLI and `kanban-dispatch`.

```ts
import { clientSettings, KanbanClient } from '@kanban-agents/client';

const client = new KanbanClient(clientSettings());   // KANBAN_URL and KANBAN_TOKEN, or ~/.config/kanban/client.json
const ticket = await client.ticket('DEV-12');
await client.move('DEV-12', { to: 'in-review', comment: 'Done' });
```

Every method throws an `ApiError` when a call fails. Its `code` is the exit code the CLI uses, and it is 1 when the server can't be reached. Response types come from the server's schemas, so a change there is a type error here.
