import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { Command } from '@commander-js/extra-typings';
import type { KanbanClient } from '@kanban-agents/client';
import { withClient } from '#src/command/hooks';
import { csv, positiveInt, readBytes, readContent, tagPart, tags, wholeNumber } from '#src/command/options';
import { printJson } from '#src/command/output';

/** Commands for the owner and agents. Everything is logged under the name of the token. */
export function ticket() {
    const print = (fn: (client: KanbanClient) => Promise<unknown>) => withClient(async (client) => printJson(await fn(client)));
    const command = new Command('ticket').description('Create, read and change tickets');

    command.command('new')
        .description('Create a ticket')
        .argument('<board>', 'board ID or prefix')
        .requiredOption('--title <title>')
        .requiredOption('--priority <n>', '1 comes first', positiveInt)
        .option('--status <id>', 'a status in the start column (default: the first one)')
        .option('--tag <name:value>', 'name:value pairs separated by commas, or repeat the option', tags)
        .option('--assign <names>', 'who to give it to, separated by commas', csv)
        .option('--delay-minutes <n>', 'keep it out of the queue for this long (default: set by the status)', wholeNumber)
        .option('--file <path>', 'markdown for the ticket, "-" for stdin')
        .action((board, { assign, file, tag, ...fields }) => print((client) =>
            client.createTicket({ board, ...fields, tags: tag, assignees: assign, content: readContent(file) })
        ));

    command.command('view')
        .description('Show everything about a ticket except its markdown, which --content prints, and the contents of its attachments')
        .argument('<ticket>')
        .option('--content', 'print the markdown instead')
        .action((id, { content }) => withClient(async (client) => {
            if (content) {
                process.stdout.write(await client.content(id));
                return;
            }

            const { visits: _visits, full: _full, ...details } = await client.ticket(id);
            const dir = process.env.KANBAN_TICKET_DIR;

            // in a run, the ticket's own files are in the worktree: edit those, they are sent back after the run
            printJson(dir !== undefined && dir !== '' && id === process.env.KANBAN_TICKET
                ? { ...details, path: join(dir, 'ticket.md'), attachmentsPath: join(dir, 'attachments') }
                : details);
        }));

    command.command('status')
        .description('Show where a ticket is, where it can move to and when to choose each')
        .argument('<ticket>')
        .action((id) => print(async (client) => {
            const found = await client.ticket(id);

            return {
                id: found.id,
                current: found.status,
                visits: found.visits,
                looping: found.looping,
                takenAt: found.takenAt,
                hold: found.hold,
                pendingMove: found.pendingMove,
                waitUntil: found.waitUntil,
                blocked: found.blocked,
                blockedBy: found.blockedBy,
                edges: found.edges,
                full: found.full,
            };
        }));

    command.command('move')
        .description('Move a ticket to another status. It goes back in the queue there, unless you use --take')
        .argument('<ticket>')
        .argument('<status>')
        .option('--from <status>', 'fail if the ticket is no longer in this status')
        .option('--assign <names>', 'who to give it to next, separated by commas (default: nobody)', csv)
        .option('--take', 'work on it starts right away, so keep it out of the queue')
        .option('--delay-minutes <n>', 'keep it out of the queue for this long (default: set by the status)', wholeNumber)
        .option('--comment <text>', 'why it moved')
        .action((id, to, { assign, ...options }) => print((client) => client.move(id, { to, ...options, assignees: assign })));

    command.command('edit')
        .description('Change a ticket. Only the options given change. Tags have their own commands')
        .argument('<ticket>')
        .option('--title <title>')
        .option('--priority <n>', '1 comes first', positiveInt)
        .option('--assign <names>', 'replaces the assignees, separated by commas. An empty value clears them', csv)
        .option('--delay-minutes <n>', 'keep it out of the queue for this long from now, 0 to stop waiting', wholeNumber)
        .option('--file <path>', 'new markdown for the ticket, "-" for stdin')
        .action((id, { assign, file, ...fields }) => print((client) =>
            client.update(id, { ...fields, assignees: assign, content: readContent(file) })
        ));

    const tag = command.command('tag').description('Add or remove a tag. A ticket has at most one value per tag name');

    tag.command('add')
        .description('Add a tag. Fails if the ticket already has one with that name, unless you use --overwrite')
        .argument('<ticket>')
        .requiredOption('--tag <name>', 'letters, digits, dashes and underscores', tagPart)
        .requiredOption('--value <value>', 'letters, digits, dashes and underscores', tagPart)
        .option('--overwrite', 'replace the value if the tag is there already')
        .action((id, { tag: name, value, overwrite }) => print((client) => client.addTag(id, name, value, overwrite)));

    tag.command('remove')
        .description('Remove a tag. Fails if the ticket has no tag with that name')
        .argument('<ticket>')
        .requiredOption('--tag <name>', 'the name of the tag', tagPart)
        .action((id, { tag: name }) => print((client) => client.removeTag(id, name)));

    command.command('attach')
        .description('Add a file to a ticket, such as a spec or a review, or replace the one with the same name')
        .argument('<ticket>')
        .argument('<file>', 'the file, "-" for stdin')
        .option('--name <name>', 'the name on the ticket, with / between folders (default: the file name)')
        .action((id, file, { name }) => print(async (client) => {
            const attached = name ?? file.split('/').pop()!;

            if (attached === '-') {
                throw new Error('Give a --name for stdin');
            }

            return client.attach(id, attached, readBytes(file));
        }));

    command.command('attachment')
        .description('Print an attachment, or save it with --out')
        .argument('<ticket>')
        .argument('<name>')
        .option('--out <file>', 'save it here instead')
        .action((id, name, { out }) => withClient(async (client) => {
            const bytes = await client.attachment(id, name);

            if (out === undefined) {
                process.stdout.write(bytes);
                return;
            }

            fs.mkdirSync(dirname(out), { recursive: true });
            fs.writeFileSync(out, bytes);
        }));

    command.command('detach')
        .description('Remove an attachment. Prints the ones left')
        .argument('<ticket>')
        .argument('<name>')
        .action((id, name) => print((client) => client.detach(id, name)));

    command.command('comment')
        .description('Add a comment to the log, on any ticket')
        .argument('<ticket>')
        .argument('<comment>')
        .action((id, comment) => print((client) => client.comment(id, comment)));

    command.command('block')
        .description('Keep a ticket out of the queue until another ticket is finished, or, with a reason, until the owner unblocks it')
        .argument('<ticket>')
        .option('--by <ticket>', 'the ticket to wait for')
        .option('--reason <text>', 'required without --by')
        .action((id, { by, reason }) => print((client) => client.block(id, { ticket: by, reason })));

    command.command('unblock')
        .description('Remove a blocker. Finished tickets stop blocking by themselves. Only the owner lifts blockers that are reasons')
        .argument('<ticket>')
        .option('--from <ticket>', 'the blocking ticket (default: the blockers that are not tickets)')
        .action((id, { from }) => print((client) => client.unblock(id, from)));

    return command;
}
