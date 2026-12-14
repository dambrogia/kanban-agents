// Stands in for claude. Follows "DO: <action> <args>" lines in its prompt, in the worktree it was started in.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';

const prompt = fs.readFileSync(0, 'utf8');
const ticket = process.env.KANBAN_TICKET;
const kanban = (...args) => execFileSync('kanban', args, { encoding: 'utf8' });

for (const line of prompt.split('\n').filter((line) => line.startsWith('DO: '))) {
    const [action, ...args] = line.slice(4).split(' ');

    if (action === 'write') {
        fs.writeFileSync(args[0], args.slice(1).join(' ') + '\n');
    } else if (action === 'move') {
        kanban('ticket', 'move', ticket, args[0]);
    } else if (action === 'block') {
        kanban('ticket', 'block', ticket, `--reason=${args.join(' ')}`);
    } else if (action === 'block-by') {
        kanban('ticket', 'block', ticket, `--by=${args[0]}`, `--reason=${args.slice(1).join(' ')}`);
    } else if (action === 'delay') {
        kanban('ticket', 'edit', ticket, `--delay-minutes=${args[0]}`);
    } else if (action === 'env') {
        const { KANBAN_URL = null, KANBAN_TOKEN = null, KANBAN_CONFIG = null } = process.env;
        fs.writeFileSync(args[0], JSON.stringify({ KANBAN_URL, KANBAN_TOKEN, KANBAN_CONFIG }));
    } else if (action === 'sleep') {
        await new Promise((done) => setTimeout(done, Number(args[0])));
    } else if (action === 'print') {
        console.log(args.join(' '));
    } else if (action === 'exit') {
        process.exit(Number(args[0]));
    }
}

console.log(JSON.stringify({ type: 'result', prompt, args: process.argv.slice(2) }));
