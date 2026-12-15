# @kanban-agents/store

Where kanban-agents keeps its tickets: the `Storage` interface of `@kanban-agents/core`, on sqlite or postgres. `kanban-server` opens it from `KANBAN_DB_URL`, with `openStorage(location)`:

| Location | Store |
|---|---|
| `sqlite:/var/lib/kanban/kanban.db`, a plain path, or `:memory:` | `SqliteStorage`: one file in WAL mode |
| `postgres://user:password@host/database` or `postgresql://…` | `PostgresStorage` |

sqlite needs no service and suits one server. Use postgres to run several servers on one database, or when writes start to queue behind sqlite's single writer.

## Transactions

Every operation runs in one transaction. Writing transactions run one at a time, against every other writer on the same database, from their first read to their commit: rules such as WIP limits, `maxTaken` across boards and blockers that never loop span tickets, so a version check on one row can't protect them.

| | Writers | Read-only |
|---|---|---|
| sqlite | `BEGIN IMMEDIATE`, waiting up to 15 s for another process's write | `BEGIN` |
| postgres | One advisory lock, taken first and held until commit, waiting up to 15 s | `REPEATABLE READ READ ONLY`: one state throughout, without keeping writers out |

A transaction can't start another one: it uses the `tx` it was given.

## Migrations

drizzle-kit writes them from `src/sqlite/schema.ts` and `src/postgres/schema.ts`, into `migrations/sqlite` and `migrations/postgres`. After changing a schema:

```sh
npm run generate:sqlite -w packages/store -- --name=<what changed>
npm run generate:postgres -w packages/store -- --name=<what changed>
```

The store applies them itself, each once, so processes that open a new database at the same time don't apply one twice:

- **sqlite:** when it is opened, counted by `PRAGMA user_version`, under `BEGIN IMMEDIATE`.
- **postgres:** on the first transaction, under an advisory lock, recorded in `kanban_migrations`. The database user has to be able to create tables in its schema. No extensions are needed.

## Search

Titles, markdown, tag values and text attachments, weighted in that order: title highest, then markdown and tags, then attachments. Both stores take the same words: runs of letters and digits, ignoring case and accents, without stemming, so `test` doesn't find `tests`. A search word may have at most 200 characters. The stores find the same tickets, but may rank them differently.

- **sqlite:** a contentless FTS5 table, ranked with `bm25`.
- **postgres:** a weighted `tsvector` column with a GIN index, ranked with `ts_rank`. The store lowercases and strips accents itself, so the database's locale doesn't matter, and no extension is needed.

postgres differs from sqlite on very long tickets, because a search vector can't hold more than 1 MB or count positions past 16 383:
- a ticket's words are indexed up to 300 000 characters in all: the title, then the markdown and tags, then attachments;
- a `"phrase"` is found only within roughly the first 16 000 words, though its words alone are found further on;
- a phrase can run from the end of one field into the start of the next, such as the title's last word and the markdown's first.

Snippets are made the same way on both, from the ticket's text.

## Limits

Neither store accepts a NUL character in text, such as a ticket's markdown, a tag, a comment or a config, as postgres can't store one. The server answers 400. Attachments are bytes and may contain anything.

## Development

Every test runs twice, on sqlite and on postgres, as the vitest projects `sqlite` and `postgres`. The postgres is the one at `KANBAN_TEST_POSTGRES_URL`, whose user has to be allowed to create databases, or else one started from the `embedded-postgres` dev dependency. Each test gets its own database, copied from a migrated template.

```sh
npm test -w packages/store                                # both
npx vitest run --project sqlite                          # from packages/store: one of them
KANBAN_TEST_POSTGRES_URL=postgres://kanban@localhost/postgres npm test -w packages/store
```

`startTestPostgres()` and `createTestDatabase(url)` from `@kanban-agents/store/testing` do the same for other packages' tests.
