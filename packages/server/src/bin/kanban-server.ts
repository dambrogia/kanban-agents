#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { openStorage } from '@kanban-agents/store';
import { createToken } from '../auth.js';
import { spec, startServer } from '../index.js';

const USAGE = `Usage:
  kanban-server [serve]                                     serve the API
  kanban-server token create <name> --role human|dispatcher [--days n]
  kanban-server spec <file>                                 write the OpenAPI document

Environment:
  KANBAN_DB_URL   a sqlite file, such as sqlite:/var/lib/kanban/kanban.db, or a postgres URL,
                  such as postgres://kanban@localhost/kanban (required, except for spec)
  KANBAN_LISTEN   host:port or unix:<path> (default 127.0.0.1:7420)
  KANBAN_WORKER_SECONDS   seconds between passes of the background work (default 60)
  and the variables the config's notification sinks name, such as TELEGRAM_BOT_TOKEN`;

const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { role: { type: 'string' }, days: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
});
const [command = 'serve', ...rest] = positionals;

const storage = () => {
    const url = process.env.KANBAN_DB_URL;

    if (url === undefined) {
        fail('Set KANBAN_DB_URL, such as sqlite:/var/lib/kanban/kanban.db or postgres://kanban@localhost/kanban');
    }

    return openStorage(url);
};

function fail(message: string): never {
    console.error(`error: ${message}\n\n${USAGE}`);
    process.exit(1);
}

if (values.help) {
    console.log(USAGE);
} else if (command === 'serve') {
    const seconds = Number(process.env.KANBAN_WORKER_SECONDS ?? 60);
    let store: ReturnType<typeof storage>;

    // a database that can't be reached or opened, or a wrong password, ends the process here, so its supervisor sees it
    try {
        store = storage();
        await store.transaction(async () => {}, { readonly: true });
    } catch (error) {
        console.error(`error: the database can't be used: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    }

    const running = await startServer(store, process.env.KANBAN_LISTEN, { workerSeconds: Number.isFinite(seconds) && seconds > 0 ? seconds : 60 });
    console.error(`kanban-server listening on ${running.url}`);

    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, () => void running.close().then(() => process.exit(0)));
    }
} else if (command === 'token' && rest[0] === 'create' && rest[1] !== undefined) {
    const role = values.role;

    if (role !== 'human' && role !== 'dispatcher') {
        fail('--role must be human or dispatcher');
    }

    // the same rules as POST /admin/tokens
    if (! /^[a-z][a-z0-9-]*$/.test(rest[1])) {
        fail('The name must be lowercase letters, digits and dashes, starting with a letter');
    }

    if (values.days !== undefined && ! (/^\d+$/.test(values.days) && Number(values.days) >= 1 && Number(values.days) <= 3650)) {
        fail('--days must be a whole number from 1 to 3650');
    }

    const days = values.days === undefined ? undefined : Number(values.days);
    const store = storage();
    // the secret is only ever shown here
    console.log(JSON.stringify(await createToken(store, { name: rest[1], role, minutes: days === undefined ? undefined : days * 24 * 60 }), null, 2));
    await store.close();
} else if (command === 'spec' && rest[0] !== undefined) {
    writeFileSync(rest[0], `${JSON.stringify(spec(), null, 2)}\n`);
} else {
    fail(`Unknown command: ${positionals.join(' ')}`);
}
