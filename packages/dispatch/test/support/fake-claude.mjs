// Stands in for claude. Follows "DO: <action> <args>" lines in its prompt, in the worktree it was started in.
import { execFileSync, execSync } from 'node:child_process';
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';

const prompt = fs.readFileSync(0, 'utf8');
const ticket = process.env.KANBAN_TICKET;
const dir = process.env.KANBAN_TICKET_DIR;
const kanban = (...args) => execFileSync('kanban', args, { encoding: 'utf8' });
// the owner's token, which a test puts in TEST_OWNER_TOKEN, to change the ticket during the run as a person would
const owner = (args, input = '') => execFileSync('kanban', args, { encoding: 'utf8', input, env: { ...process.env, KANBAN_TOKEN: process.env.TEST_OWNER_TOKEN } });
const write = (file, text) => {
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
};

// what it ends with, instead of the default result line
let final;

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
        const { KANBAN_URL = null, KANBAN_TOKEN = null, KANBAN_CONFIG = null, KANBAN_TICKET_DIR = null } = process.env;
        fs.writeFileSync(args[0], JSON.stringify({ KANBAN_URL, KANBAN_TOKEN, KANBAN_CONFIG, KANBAN_TICKET_DIR, argv: process.argv }));
    } else if (action === 'read-ticket') {
        // copies the ticket's markdown, as the run sees it, to a file
        fs.copyFileSync(join(dir, 'ticket.md'), args[0]);
    } else if (action === 'edit-ticket') {
        fs.writeFileSync(join(dir, 'ticket.md'), args.join(' ') + '\n');
    } else if (action === 'big-ticket') {
        fs.writeFileSync(join(dir, 'ticket.md'), 'x'.repeat(Number(args[0])));
    } else if (action === 'attach') {
        write(join(dir, 'attachments', args[0]), args.slice(1).join(' ') + '\n');
    } else if (action === 'rm') {
        fs.rmSync(join(dir, 'attachments', args[0]));
    } else if (action === 'owner-edit') {
        owner(['ticket', 'edit', ticket, '--file', '-'], args.join(' ') + '\n');
    } else if (action === 'owner-attach') {
        owner(['ticket', 'attach', ticket, '-', '--name', args[0]], args.slice(1).join(' ') + '\n');
    } else if (action === 'view-ticket') {
        fs.writeFileSync(args[0], kanban('ticket', 'view', ticket));
    } else if (action === 'stop-server-once') {
        // the first run only: later runs find the marker
        if (! fs.existsSync(args[0])) {
            fs.writeFileSync(args[0], '');
            const pid = Number(process.env.TEST_SERVER_PID);
            process.kill(pid);

            // until it is really gone, so the supervisor's next call can't still reach it
            for (let alive = true; alive;) {
                try {
                    process.kill(pid, 0);
                    await new Promise((done) => setTimeout(done, 20));
                } catch {
                    alive = false;
                }
            }
        }
    } else if (action === 'sh') {
        // anything else the agent could do in its worktree, such as making links
        execSync(args.join(' '), { stdio: 'inherit', shell: '/bin/sh' });
    } else if (action === 'env-all') {
        fs.writeFileSync(args[0], JSON.stringify(process.env));
    } else if (action === 'cli-edit-ticket') {
        // the same text in ticket.md and through the CLI, as an agent that does both would
        fs.writeFileSync(join(dir, 'ticket.md'), args.join(' ') + '\n');
        kanban('ticket', 'edit', ticket, '--file', join(dir, 'ticket.md'));
    } else if (action === 'binary') {
        write(join(dir, 'attachments', args[0]), Buffer.from(Array.from({ length: 256 }, (_, byte) => byte)));
    } else if (action === 'empty') {
        write(join(dir, 'attachments', args[0]), '');
    } else if (action === 'revoke-own-token') {
        // the owner revokes this run's token, as if it had expired
        const tokens = JSON.parse(owner(['token', 'list']));
        const own = tokens.find((token) => token.role === 'agent' && token.revokedAt === null && token.scope?.ticket === ticket);
        owner(['token', 'revoke', own.id]);
    } else if (action === 'sleep') {
        await new Promise((done) => setTimeout(done, Number(args[0])));
    } else if (action === 'print') {
        console.log(args.join(' '));
    } else if (action === 'result') {
        final = args.join(' ');
    } else if (action === 'exit') {
        process.exit(Number(args[0]));
    }
}

console.log(final ?? JSON.stringify({ type: 'result', prompt, args: process.argv.slice(2) }));
