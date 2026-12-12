import { Command } from '@commander-js/extra-typings';
import { loadConfig } from '#src/command/hooks';
import { csv, positiveInt, readContent, wholeNumber } from '#src/command/options';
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
        .option('--tags <tags>', 'separated by commas', csv)
        .option('--keywords <keywords>', 'for finding the ticket, separated by commas', csv)
        .option('--assign <names>', 'who to give it to, separated by commas', csv)
        .option('--delay-minutes <n>', 'keep it out of the queue for this long (default: set by the status)', wholeNumber)
        .option('--file <path>', 'markdown for the ticket, "-" for stdin')
        .action((id, { assign, file, ...fields }) => printJson(summary(
            Board.find(id, loadConfig(configFile()))
                .createTicket({ ...fields, assignees: assign, content: readContent(file) })
        )));

    command.command('view')
        .description('Show everything about a ticket except its markdown, which is at "path"')
        .argument('<ticket>')
        .option('--content', 'print the markdown instead')
        .action((id, { content }) => {
            const ticket = find(id);

            if (content) {
                process.stdout.write(ticket.content());
                return;
            }

            printJson({ ...summary(ticket), blockedBy: ticket.blockers(), edges: ticket.edges(), log: ticket.log() });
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
        .description('Change a ticket. Lists are replaced, and an empty value clears them')
        .argument('<ticket>')
        .option('--title <title>')
        .option('--priority <n>', '1 comes first', positiveInt)
        .option('--tags <tags>', 'separated by commas', csv)
        .option('--keywords <keywords>', 'for finding the ticket, separated by commas', csv)
        .option('--assign <names>', 'separated by commas', csv)
        .option('--delay-minutes <n>', 'keep it out of the queue for this long from now, 0 to stop waiting', wholeNumber)
        .option('--file <path>', 'new markdown for the ticket, "-" for stdin')
        .action((id, { assign, file, ...fields }) => {
            const ticket = find(id);
            ticket.update({ ...fields, assignees: assign, content: readContent(file) });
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
