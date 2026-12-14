import { Command } from '@commander-js/extra-typings';
import type { KanbanClient } from '@kanban-agents/client';
import { withClient } from '#src/command/hooks';
import { csv, positiveInt, wholeNumber } from '#src/command/options';
import { printJson } from '#src/command/output';

/** The queue and the runs on its tickets. For dispatchers, and the owner. */
export function dispatch() {
    const print = (fn: (client: KanbanClient) => Promise<unknown>) => withClient(async (client) => printJson(await fn(client)));
    const command = new Command('dispatch').description('Take tickets from the queue and run work on them. For dispatchers and the owner');

    command.command('pop')
        .description('Take the next ticket, so nobody else gets it. Several boards are one queue. Prints null if there is none')
        .argument('<boards...>')
        .option('--status <ids>', 'only these statuses, separated by commas', csv)
        .option('--max-taken <n>', 'only take one while fewer tickets than this are taken on these boards together. Other pops that share a board with these also use up this room', positiveInt)
        .action((boards, { status, maxTaken }) => print((client) => client.dispatch.pop({ boards, statuses: status, maxTaken })));

    command.command('hold')
        .description('Keep a taken ticket out of the queue until commit or abort. Moves made meanwhile are only recorded')
        .argument('<ticket>')
        .requiredOption('--by <name>', 'who holds it, e.g. the run that works on it')
        .action((id, { by }) => print((client) => client.dispatch.hold(id, by)));

    command.command('commit')
        .description("End the hold, and apply the move made while it was held, if any. Revokes the run's agent tokens")
        .argument('<ticket>')
        .action((id) => print((client) => client.dispatch.commit(id)));

    command.command('abort')
        .description("End the hold, discard the move made while it was held, and put the ticket back in the queue. Revokes the run's agent tokens")
        .argument('<ticket>')
        .requiredOption('--reason <text>')
        .action((id, { reason }) => print((client) => client.dispatch.abort(id, reason)));

    command.command('heartbeat')
        .description('Show that work on the ticket is still going, and restart its stale clock')
        .argument('<ticket>')
        .action((id) => print((client) => client.dispatch.heartbeat(id)));

    command.command('release')
        .description('Put a taken ticket back in the queue')
        .argument('<ticket>')
        .action((id) => print((client) => client.dispatch.release(id)));

    command.command('delay')
        .description('Keep the ticket out of the queue for this long from now. 0 ends the wait')
        .argument('<ticket>')
        .argument('<minutes>', 'whole minutes', wholeNumber)
        .action((id, minutes) => print((client) => client.dispatch.delay(id, minutes)));

    command.command('assign')
        .description('Replace who works on the ticket next. An empty list clears them')
        .argument('<ticket>')
        .argument('<names>', 'separated by commas', csv)
        .action((id, names) => print((client) => client.dispatch.assign(id, names)));

    command.command('block')
        .description('Block the ticket on another ticket, or on a reason for the owner')
        .argument('<ticket>')
        .option('--by <ticket>', 'the ticket to wait for')
        .option('--reason <text>', 'required without --by')
        .action((id, { by, reason }) => print((client) => client.dispatch.block(id, { ticket: by, reason })));

    command.command('agent-token')
        .description("A token for the agent of a run on a held ticket. It may only change that ticket and the ones it creates. Prints it with its secret")
        .argument('<ticket>')
        .requiredOption('--run <id>')
        .requiredOption('--name <agent>', 'the agent, which the log shows with the ticket and run')
        .requiredOption('--minutes <n>', 'when it expires, if the run never ends', positiveInt)
        .action((ticket, { run, name, minutes }) => print((client) => client.dispatch.agentToken({ ticket, run, name, minutes })));

    return command;
}
