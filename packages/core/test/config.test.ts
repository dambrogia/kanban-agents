import { describe, expect, it } from 'vitest';
import { MAX_FILE_BYTES, validateConfig } from '#src/config';
import { ConfigError } from '#src/errors';
import { exampleConfig } from './support.js';

type Config = ReturnType<typeof exampleConfig>;

describe('config', () => {
    it('accepts the example, and fills in every id from its key', () => {
        const board = validateConfig(exampleConfig()).boards.development!;

        expect(board.id).toBe('development');
        expect(board.columns.todo!.id).toBe('todo');
        expect(board.columns.todo!.statuses.ready!.id).toBe('ready');
    });

    it('gives boards the columns and WIP limit of their workflow, unless they set their own limit', () => {
        const value = exampleConfig();
        const { columns, wipLimit, ...development } = value.boards.development;
        value.workflows = { delivery: { wipLimit, columns } };
        value.boards = {
            development: { ...development, workflow: 'delivery' },
            support: { label: 'Support', prefix: 'SUP', workflow: 'delivery', wipLimit: 1 },
        };

        const { boards } = validateConfig(value);
        expect(boards.development).toEqual({ ...validateConfig(exampleConfig()).boards.development, workflow: 'delivery' });
        expect(boards.support).toMatchObject({ id: 'support', wipLimit: 1, columns: boards.development!.columns });
    });

    it('throws a ConfigError that lists the problems', () => {
        expect(() => validateConfig({})).toThrow(ConfigError);
        expect(() => validateConfig({})).toThrow(/boards/);
    });

    it('takes a webhook whose URL is in an environment variable', () => {
        const { notify } = validateConfig({ ...exampleConfig(), notify: [{ type: 'webhook', levels: ['critical'], urlEnv: 'SLACK_URL' }] });

        expect(notify).toEqual([{ type: 'webhook', name: 'webhook-1', levels: ['critical'], urlEnv: 'SLACK_URL' }]);
    });

    it('names each sink after its type and position, unless it has a name', () => {
        const { notify } = validateConfig({
            ...exampleConfig(),
            notify: [
                { type: 'command', levels: ['warn'], run: 'a' },
                { type: 'command', name: 'sms', levels: ['critical'], run: 'b' },
                { type: 'webhook', levels: ['info'], url: 'https://example.com' },
            ],
        });

        expect(notify.map((sink) => sink.name)).toEqual(['command-1', 'sms', 'webhook-3']);
    });

    it('caps the markdown and an attachment at 64 MB, the largest file an export holds', () => {
        const MB = 1024 * 1024;

        expect(MAX_FILE_BYTES).toBe(64 * MB);
        expect(validateConfig({ ...exampleConfig(), limits: { ticketBytes: 64 * MB, attachmentBytes: 64 * MB } }).limits).toMatchObject({ ticketBytes: 64 * MB, attachmentBytes: 64 * MB });
        expect(() => validateConfig({ ...exampleConfig(), limits: { attachmentBytes: 64 * MB + 1 } })).toThrow(/attachmentBytes/);
        expect(() => validateConfig({ ...exampleConfig(), limits: { ticketBytes: 64 * MB + 1 } })).toThrow(/ticketBytes/);
        // all of a ticket's attachments together aren't one file
        expect(validateConfig({ ...exampleConfig(), limits: { ticketAttachmentBytes: 200 * MB } }).limits.ticketAttachmentBytes).toBe(200 * MB);
    });

    it('fills in the default limits, and takes others', () => {
        expect(validateConfig(exampleConfig()).limits).toEqual({
            ticketBytes: 64 * 1024, attachmentBytes: 10 * 1024 * 1024, ticketAttachmentBytes: 50 * 1024 * 1024,
        });
        expect(validateConfig({ ...exampleConfig(), limits: { ticketBytes: 10 } }).limits.ticketBytes).toBe(10);
    });

    it('allows the same status on more than one board', () => {
        const value = exampleConfig();
        value.boards.support = { ...value.boards.development, id: 'support', prefix: 'SUP' };

        expect(() => validateConfig(value)).not.toThrow();
    });

    const invalid: [string, (config: Config, board: Config) => void, RegExp][] = [
        ['a missing prefix', (_, board) => { delete board.prefix; }, /prefix/],
        ['a lowercase prefix', (_, board) => { board.prefix = 'dev'; }, /uppercase/],
        ['a prefix used twice', (config, board) => { config.boards.other = { ...board, id: 'other' }; }, /already used by board/],
        ['a status key that is not folder-safe', (_, board) => { board.columns.todo.statuses['../up'] = board.columns.todo.statuses.ready; }, /must be lowercase/],
        ['a board with columns and a workflow', (config, board) => {
            config.workflows = { delivery: { columns: board.columns } };
            board.workflow = 'delivery';
        }, /has columns and a workflow/],
        ['a board with neither columns nor a workflow', (_, board) => { delete board.columns; }, /needs columns or a workflow/],
        ['a board with an unknown workflow', (_, board) => {
            delete board.columns;
            board.workflow = 'nope';
        }, /"nope" is not in workflows/],
        ['a mistake in a workflow', (config, board) => {
            config.workflows = { delivery: { columns: structuredClone(board.columns) } };
            config.workflows.delivery.columns.todo.statuses.ready.edges.nope = 'x';
            delete board.columns;
            board.workflow = 'delivery';
        }, /"nope" is not a status on this board[\s\S]*workflows\.delivery\.columns\.todo\.statuses\.ready\.edges/],
        ['a root, which is no longer part of the board config', (config) => { config.root = './kanban'; }, /root/],
        ['an unknown limit', (config) => { config.limits = { tickets: 1 }; }, /tickets/],
        ['a sink of an unknown type', (config) => { config.notify = [{ type: 'pager', levels: ['critical'] }]; }, /notify/],
        ['a sink without levels', (config) => { config.notify = [{ type: 'command', levels: [], run: 'x' }]; }, /levels/],
        ['a sink with an unknown level', (config) => { config.notify = [{ type: 'command', levels: ['loud'], run: 'x' }]; }, /levels/],
        ['a secret given as a value instead of a variable name', (config) => {
            config.notify = [{ type: 'telegram', levels: ['action'], botTokenEnv: '123:abc', chatIdEnv: 'CHAT' }];
        }, /environment variable/],
        ['an unknown watch setting', (config) => { config.watch = { staleMinutes: 5 }; }, /staleMinutes/],
        ['two sinks with the same name, given or by default', (config) => {
            config.notify = [
                { type: 'webhook', name: 'webhook-2', levels: ['action'], url: 'https://example.com/a' },
                { type: 'webhook', levels: ['action'], url: 'https://example.com/b' },
            ];
        }, /"webhook-2" is already the name of another sink/],
        ['a webhook with both url and urlEnv', (config) => {
            config.notify = [{ type: 'webhook', levels: ['action'], url: 'https://example.com/a', urlEnv: 'HOOK_URL' }];
        }, /needs url or urlEnv, not both/],
        ['a webhook with neither url nor urlEnv', (config) => { config.notify = [{ type: 'webhook', levels: ['action'] }]; }, /needs url or urlEnv/],
        ['a dispatcher silence shorter than the 1 minute calls are recorded in', (config) => { config.watch = { dispatcherSilentMinutes: 1 }; }, /dispatcherSilentMinutes/],
        ['a board ID that differs from its key', (_, board) => { board.id = 'dev'; }, /must match its key "development"/],
        ['a column ID that differs from its key', (_, board) => { board.columns.todo.id = 'other'; }, /must match its key "todo"/],
        ['a status ID that differs from its key', (_, board) => { board.columns.todo.statuses.ready.id = 'other'; }, /must match its key "ready"/],
        ['a status in two columns of one board', (_, board) => {
            board.columns.active.statuses.ready = board.columns.todo.statuses.ready;
        }, /already in column "todo"/],
        ['an edge to a status the board lacks', (_, board) => { board.columns.todo.statuses.ready.edges.nope = 'x'; }, /"nope" is not a status on this board/],
        ['an edge without a description', (_, board) => { board.columns.todo.statuses.ready.edges.backlog = ''; }, /edges/],
        ['a status without a stale limit', (_, board) => { delete board.columns.todo.statuses.ready.staleAfterMinutes; }, /staleAfterMinutes/],
        ['a stale limit of zero', (_, board) => { board.columns.todo.statuses.ready.staleAfterMinutes = 0; }, /staleAfterMinutes/],
        ['a status without a limit for taken tickets', (_, board) => { delete board.columns.todo.statuses.ready.takenStaleAfterMinutes; }, /takenStaleAfterMinutes/],
        ['a WIP limit of zero', (_, board) => { board.wipLimit = 0; }, /wipLimit/],
        ['a start column that opts out of WIP', (_, board) => { board.columns.todo.countsTowardWip = false; }, /only for columns between/],
        ['an end column that opts out of WIP', (_, board) => { board.columns.complete.countsTowardWip = false; }, /only for columns between/],
        ['a delay in the end column', (_, board) => { board.columns.complete.statuses.done.delayMinutes = 5; }, /not for the end column/],
        ['a looping limit of zero', (_, board) => { board.columns.todo.statuses.ready.loopingAfterVisits = 0; }, /loopingAfterVisits/],
        ['no start column', (_, board) => { delete board.columns.todo.start; }, /exactly one start column, found 0/],
        ['two start columns', (_, board) => { board.columns.active.start = true; }, /exactly one start column, found 2/],
        ['no end column', (_, board) => { delete board.columns.complete.end; }, /exactly one end column, found 0/],
        ['two end columns', (_, board) => { board.columns.active.end = true; }, /exactly one end column, found 2/],
        ['one column as both start and end', (_, board) => {
            board.columns.todo.end = true;
            delete board.columns.complete.end;
        }, /both the start and the end/],
        ['a start column without statuses', (_, board) => { board.columns.todo.statuses = {}; }, /needs a status for new tickets/],
    ];

    it.each(invalid)('rejects %s', (_, change, message) => {
        const value = exampleConfig();
        change(value, value.boards.development);

        expect(() => validateConfig(value)).toThrow(message);
    });
});
