// Runs from dist in its own process:
// race.mjs <config> <start time> <process number> create <count> | move <id> <status> | pop [max taken] | pop-boards <boards,…:max taken> <boards,…:max taken> | start | block <process count> | keywords <count> | tag
import { Board } from '#src/service/board';
import { config } from '#src/service/config';
import { popFrom } from '#src/service/queue';
import { buildIndex } from '#src/service/search';

const [configFile, startAt, number, action, ...args] = process.argv.slice(2);
const board = new Board('development', config(configFile));
const own = () => board.ticket(`DEV-${number}`);
const ticket = { move: () => board.ticket(args[0]), block: own, start: own }[action]?.();

const actions = {
    create: () => Array.from({ length: Number(args[0]) }, () => board.createTicket({ title: 'race', priority: 1 }).id),
    move: () => {
        ticket.move(args[1], { author: `agent-${number}` });
        return 'moved';
    },
    pop: () => board.pop([], { maxTaken: args[0] && Number(args[0]) })?.id ?? null,
    // odd processes pop from the first group of boards, even ones from the second
    'pop-boards': () => {
        const [ids, max] = args[Number(number) % 2 === 1 ? 0 : 1].split(':');
        return popFrom(ids.split(',').map((id) => Board.find(id, config(configFile))), { maxTaken: Number(max) })?.id ?? null;
    },
    start: () => {
        ticket.move('in-progress');
        return 'started';
    },
    // the first process keeps rebuilding the index while the others change it
    keywords: () => {
        for (let i = 0; i < Number(args[0]); i++) {
            if (number === '1') {
                buildIndex(board);
            } else {
                const created = board.createTicket({ title: 'race', priority: 1, keywords: ['race', 'old'] });
                created.removeKeywords(['old']);
                created.addKeywords([`p${number}`]);
            }
        }
        return 'done';
    },
    // every process adds its own tag to the same ticket
    tag: () => {
        board.ticket('DEV-1').addTag(`p${number}`, 'x');
        return 'tagged';
    },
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
