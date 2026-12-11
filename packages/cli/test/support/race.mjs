// Runs from dist in its own process:
// race.mjs <config> <start time> <process number> create <count> | move <id> <status> | pop | block <process count>
import { Board } from '#src/service/board';
import { config } from '#src/service/config';

const [configFile, startAt, number, action, ...args] = process.argv.slice(2);
const board = new Board('development', config(configFile));
const ticket = { move: () => board.ticket(args[0]), block: () => board.ticket(`DEV-${number}`) }[action]?.();

const actions = {
    create: () => Array.from({ length: Number(args[0]) }, () => board.createTicket({ title: 'race', priority: 1 }).id),
    move: () => {
        ticket.move(args[1], { author: `agent-${number}` });
        return 'moved';
    },
    pop: () => board.pop()?.id ?? null,
    block: () => {
        ticket.block({ ticket: `DEV-${Number(number) % Number(args[0]) + 1}` });
        return 'blocked';
    },
};

// every process loads first, then they all write at the same moment
while (Date.now() < Number(startAt));

try {
    console.log(JSON.stringify(actions[action]()));
} catch (error) {
    console.log(JSON.stringify(error.name));
}
