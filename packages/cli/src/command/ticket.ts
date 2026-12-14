import * as fs from 'node:fs';
import { dirname } from 'node:path';
import { Command } from '@commander-js/extra-typings';
import type { Kanban, TicketView } from '@kanban-agents/core';
import { withKanban } from '#src/command/hooks';
import { csv, positiveInt, readBytes, readContent, tagPart, tags, wholeNumber } from '#src/command/options';
import { printJson, summary } from '#src/command/output';

export function ticket(configFile: () => string | undefined) {
    const run = <T>(fn: (kanban: Kanban) => Promise<T>) => withKanban(configFile(), fn);
    /** Prints the ticket as it is after the change. */
    const change = (fn: (kanban: Kanban) => Promise<TicketView>) => run(async (kanban) => printJson(summary(await fn(kanban))));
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
        .option('--author <name>')
        .action((board, { assign, file, tag, ...fields }) => change((kanban) =>
            kanban.createTicket(board, { ...fields, tags: tag, assignees: assign, content: readContent(file) })
        ));

    command.command('view')
        .description('Show everything about a ticket except its markdown, which --content prints, and the contents of its attachments')
        .argument('<ticket>')
        .option('--content', 'print the markdown instead')
        .action((id, { content }) => run(async (kanban) => {
            const view = await kanban.ticket(id);

            if (content) {
                process.stdout.write(view.ticket.content);
                return;
            }

            printJson({
                ...summary(view),
                attachments: await kanban.attachments(id),
                blockedBy: view.blockers,
                edges: view.edges,
                log: await kanban.log(id),
            });
        }));

    command.command('status')
        .description('Show where a ticket is, where it can move to and when to choose each')
        .argument('<ticket>')
        .action((id) => run(async (kanban) => {
            const { ticket, visits, looping, blocked, blockers, edges, fullEdges } = await kanban.ticket(id);

            printJson({
                id: ticket.id,
                current: ticket.status,
                visits,
                looping,
                takenAt: ticket.takenAt,
                hold: ticket.hold,
                pendingMove: ticket.pendingMove,
                waitUntil: ticket.waitUntil,
                blocked,
                blockedBy: blockers,
                edges,
                full: fullEdges,
            });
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
        .option('--author <name>')
        .action((id, to, { assign, ...options }) => change((kanban) => kanban.move(id, to, { ...options, assignees: assign })));

    command.command('edit')
        .description('Change a ticket. Only the options given change. Tags have their own commands')
        .argument('<ticket>')
        .option('--title <title>')
        .option('--priority <n>', '1 comes first', positiveInt)
        .option('--assign <names>', 'replaces the assignees, separated by commas. An empty value clears them', csv)
        .option('--delay-minutes <n>', 'keep it out of the queue for this long from now, 0 to stop waiting', wholeNumber)
        .option('--file <path>', 'new markdown for the ticket, "-" for stdin')
        .action((id, { assign, file, ...fields }) => change((kanban) =>
            kanban.update(id, { ...fields, assignees: assign, content: readContent(file) })
        ));

    const tag = command.command('tag').description('Add or remove a tag. A ticket has at most one value per tag name');

    tag.command('add')
        .description('Add a tag. Fails if the ticket already has one with that name, unless you use --overwrite')
        .argument('<ticket>')
        .requiredOption('--tag <name>', 'letters, digits, dashes and underscores', tagPart)
        .requiredOption('--value <value>', 'letters, digits, dashes and underscores', tagPart)
        .option('--overwrite', 'replace the value if the tag is there already')
        .action((id, { tag: name, value, overwrite }) => change((kanban) => kanban.addTag(id, name, value, { overwrite })));

    tag.command('remove')
        .description('Remove a tag. Fails if the ticket has no tag with that name')
        .argument('<ticket>')
        .requiredOption('--tag <name>', 'the name of the tag', tagPart)
        .action((id, { tag: name }) => change((kanban) => kanban.removeTag(id, name)));

    command.command('attach')
        .description('Add a file to a ticket, such as a spec or a review, or replace the one with the same name')
        .argument('<ticket>')
        .argument('<file>', 'the file, "-" for stdin')
        .option('--name <name>', 'the name on the ticket, with / between folders (default: the file name)')
        .action((id, file, { name }) => run(async (kanban) => {
            const attached = name ?? file.split('/').pop()!;

            if (attached === '-') {
                throw new Error('Give a --name for stdin');
            }

            printJson(await kanban.attach(id, attached, readBytes(file)));
        }));

    command.command('attachment')
        .description('Print an attachment, or save it with --out')
        .argument('<ticket>')
        .argument('<name>')
        .option('--out <file>', 'save it here instead')
        .action((id, name, { out }) => run(async (kanban) => {
            const { bytes } = await kanban.attachment(id, name);

            if (out === undefined) {
                process.stdout.write(bytes);
                return;
            }

            fs.mkdirSync(dirname(out), { recursive: true });
            fs.writeFileSync(out, bytes);
        }));

    command.command('detach')
        .description('Remove an attachment')
        .argument('<ticket>')
        .argument('<name>')
        .action((id, name) => run(async (kanban) => {
            await kanban.detach(id, name);
            printJson(await kanban.attachments(id));
        }));

    command.command('comment')
        .description('Add a comment to the log')
        .argument('<ticket>')
        .argument('<comment>')
        .requiredOption('--author <name>')
        .action((id, comment, { author }) => change((kanban) => kanban.comment(id, author, comment)));

    command.command('block')
        .description('Keep a ticket out of the queue until another ticket is finished, or until it is unblocked')
        .argument('<ticket>')
        .option('--by <ticket>', 'the ticket to wait for')
        .option('--reason <text>', 'required without --by')
        .option('--author <name>')
        .action((id, { by, reason, author }) => change((kanban) => kanban.block(id, { ticket: by, reason }, author)));

    command.command('unblock')
        .description('Remove a blocker. Finished tickets stop blocking by themselves')
        .argument('<ticket>')
        .option('--from <ticket>', 'the blocking ticket (default: the blockers that are not tickets)')
        .option('--author <name>')
        .action((id, { from, author }) => change((kanban) => kanban.unblock(id, from, author)));

    command.command('hold')
        .description('Keep a taken ticket out of the queue until commit or abort. Moves made meanwhile are only recorded')
        .argument('<ticket>')
        .requiredOption('--by <name>', 'who holds it, e.g. the run that works on it')
        .action((id, { by }) => change((kanban) => kanban.hold(id, by)));

    command.command('commit')
        .description('End the hold, and apply the move made while it was held, if any')
        .argument('<ticket>')
        .option('--author <name>')
        .action((id, { author }) => change((kanban) => kanban.commit(id, author)));

    command.command('abort')
        .description('End the hold, discard the move made while it was held, and put the ticket back in the queue')
        .argument('<ticket>')
        .requiredOption('--reason <text>')
        .option('--author <name>')
        .action((id, { reason, author }) => change((kanban) => kanban.abort(id, reason, author)));

    command.command('heartbeat')
        .description('Show that work on the ticket is still going, and restart its stale clock')
        .argument('<ticket>')
        .option('--author <name>')
        .action((id, { author }) => change((kanban) => kanban.heartbeat(id, author)));

    command.command('release')
        .description('Put a taken ticket back in the queue')
        .argument('<ticket>')
        .option('--author <name>')
        .action((id, { author }) => change((kanban) => kanban.release(id, author)));

    return command;
}
