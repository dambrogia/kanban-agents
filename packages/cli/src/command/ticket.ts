import { Command } from '@commander-js/extra-typings';
import { loadConfig } from '#src/command/hooks';
import { csv, positiveInt, readContent, tagPart, tags, wholeNumber } from '#src/command/options';
import { printJson, summary } from '#src/command/output';
import { Board } from '#src/service/board';
import { ConflictError } from '#src/service/errors';

export function ticket(configFile: () => string | undefined) {
    const find = (id: string) => Board.ticket(id, loadConfig(configFile()));
    const command = new Command('ticket').description('Create, read and change tickets');

    command.command('new')
        .description('Create a ticket')
        .argument('<board>', 'board ID or prefix')
        .requiredOption('--title <title>')
        .requiredOption('--priority <n>', '1 comes first', positiveInt)
        .option('--status <id>', 'a status in the start column (default: the first one)')
        .option('--tag <name:value>', 'name:value pairs separated by commas, or repeat the option', tags)
        .option('--keywords <keywords>', 'for finding the ticket, separated by commas', csv)
        .option('--assign <names>', 'who to give it to, separated by commas', csv)
        .option('--delay-minutes <n>', 'keep it out of the queue for this long (default: set by the status)', wholeNumber)
        .option('--file <path>', 'markdown for the ticket, "-" for stdin')
        .action((id, { assign, file, tag, ...fields }) => printJson(summary(
            Board.find(id, loadConfig(configFile()))
                .createTicket({ ...fields, tags: tag, assignees: assign, content: readContent(file) })
        )));

    command.command('view')
        .description('Show everything about a ticket except its markdown, which is at "path", and its attachments, which are listed with their paths')
        .argument('<ticket>')
        .option('--content', 'print the markdown instead')
        .action((id, { content }) => {
            const ticket = find(id);

            if (content) {
                process.stdout.write(ticket.content());
                return;
            }

            printJson({
                ...summary(ticket),
                attachmentsPath: ticket.attachmentsPath,
                attachments: ticket.attachments(),
                blockedBy: ticket.blockers(),
                edges: ticket.edges(),
                log: ticket.log(),
            });
        });

    command.command('status')
        .description('Show where a ticket is, where it can move to and when to choose each')
        .argument('<ticket>')
        .action((id) => {
            const ticket = find(id);

            printJson({
                id: ticket.id,
                current: ticket.status,
                visits: ticket.visits(),
                looping: ticket.isLooping(),
                takenAt: ticket.meta.takenAt,
                hold: ticket.meta.hold,
                pendingMove: ticket.meta.pendingMove,
                waitUntil: ticket.meta.waitUntil,
                blocked: ticket.isBlocked(),
                blockedBy: ticket.blockers(),
                edges: ticket.edges(),
                full: ticket.fullEdges(),
            });
        });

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
        .action((id, to, { from, assign, ...options }) => {
            const ticket = find(id);

            if (from !== undefined && from !== ticket.status) {
                throw new ConflictError(`${id}: expected status ${from}, but it is now ${ticket.status}`);
            }

            ticket.move(to, { ...options, assignees: assign });
            printJson(summary(ticket));
        });

    command.command('edit')
        .description('Change a ticket. Only the options given change. Tags and keywords have their own commands')
        .argument('<ticket>')
        .option('--title <title>')
        .option('--priority <n>', '1 comes first', positiveInt)
        .option('--assign <names>', 'replaces the assignees, separated by commas. An empty value clears them', csv)
        .option('--delay-minutes <n>', 'keep it out of the queue for this long from now, 0 to stop waiting', wholeNumber)
        .option('--file <path>', 'new markdown for the ticket, "-" for stdin')
        .action((id, { assign, file, ...fields }) => {
            const ticket = find(id);
            ticket.update({ ...fields, assignees: assign, content: readContent(file) });
            printJson(summary(ticket));
        });

    const tag = command.command('tag').description('Add or remove a tag. A ticket has at most one value per tag name');

    tag.command('add')
        .description('Add a tag. Fails if the ticket already has one with that name, unless you use --overwrite')
        .argument('<ticket>')
        .requiredOption('--tag <name>', 'letters, digits, dashes and underscores', tagPart)
        .requiredOption('--value <value>', 'letters, digits, dashes and underscores', tagPart)
        .option('--overwrite', 'replace the value if the tag is there already')
        .action((id, { tag: name, value, overwrite }) => {
            const ticket = find(id);
            ticket.addTag(name, value, { overwrite });
            printJson(summary(ticket));
        });

    tag.command('remove')
        .description('Remove a tag. Fails if the ticket has no tag with that name')
        .argument('<ticket>')
        .requiredOption('--tag <name>', 'the name of the tag', tagPart)
        .action((id, { tag: name }) => {
            const ticket = find(id);
            ticket.removeTag(name);
            printJson(summary(ticket));
        });

    const keyword = command.command('keyword').description('Add or remove keywords, which are how tickets are found with search');

    keyword.command('add')
        .description('Add keywords. Ones the ticket has already are kept once')
        .argument('<ticket>')
        .argument('<keywords>', 'separated by commas', csv)
        .action((id, keywords) => {
            const ticket = find(id);
            ticket.addKeywords(keywords);
            printJson(summary(ticket));
        });

    keyword.command('remove')
        .description('Remove keywords. Ones the ticket doesn\'t have are ignored')
        .argument('<ticket>')
        .argument('<keywords>', 'separated by commas', csv)
        .action((id, keywords) => {
            const ticket = find(id);
            ticket.removeKeywords(keywords);
            printJson(summary(ticket));
        });

    command.command('comment')
        .description('Add a comment to the log')
        .argument('<ticket>')
        .argument('<comment>')
        .requiredOption('--author <name>')
        .action((id, comment, { author }) => {
            const ticket = find(id);
            ticket.comment(author, comment);
            printJson(summary(ticket));
        });

    command.command('block')
        .description('Keep a ticket out of the queue until another ticket is finished, or until it is unblocked')
        .argument('<ticket>')
        .option('--by <ticket>', 'the ticket to wait for')
        .option('--reason <text>', 'required without --by')
        .option('--author <name>')
        .action((id, { by, reason, author }) => {
            const ticket = find(id);
            ticket.block({ ticket: by, reason }, author);
            printJson(summary(ticket));
        });

    command.command('unblock')
        .description('Remove a blocker. Finished tickets stop blocking by themselves')
        .argument('<ticket>')
        .option('--from <ticket>', 'the blocking ticket (default: the blockers that are not tickets)')
        .option('--author <name>')
        .action((id, { from, author }) => {
            const ticket = find(id);
            ticket.unblock(from, author);
            printJson(summary(ticket));
        });

    command.command('hold')
        .description('Keep a taken ticket out of the queue until commit or abort. Moves made meanwhile are only recorded')
        .argument('<ticket>')
        .requiredOption('--by <name>', 'who holds it, e.g. the run that works on it')
        .action((id, { by }) => {
            const ticket = find(id);
            ticket.hold(by);
            printJson(summary(ticket));
        });

    command.command('commit')
        .description('End the hold, and apply the move made while it was held, if any')
        .argument('<ticket>')
        .option('--author <name>')
        .action((id, { author }) => {
            const ticket = find(id);
            ticket.commit(author);
            printJson(summary(ticket));
        });

    command.command('abort')
        .description('End the hold, discard the move made while it was held, and put the ticket back in the queue')
        .argument('<ticket>')
        .requiredOption('--reason <text>')
        .option('--author <name>')
        .action((id, { reason, author }) => {
            const ticket = find(id);
            ticket.abort(reason, author);
            printJson(summary(ticket));
        });

    command.command('heartbeat')
        .description('Show that work on the ticket is still going, and restart its stale clock')
        .argument('<ticket>')
        .option('--author <name>')
        .action((id, { author }) => {
            const ticket = find(id);
            ticket.heartbeat(author);
            printJson(summary(ticket));
        });

    command.command('release')
        .description('Put a taken ticket back in the queue')
        .argument('<ticket>')
        .option('--author <name>')
        .action((id, { author }) => {
            const ticket = find(id);
            ticket.release(author);
            printJson(summary(ticket));
        });

    return command;
}
