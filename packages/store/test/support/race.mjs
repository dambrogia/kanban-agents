// Runs from dist in its own process:
// race.mjs <config> <start time> <process number> create <count> | move <id> <status> | pop [max taken] | pop-boards <boards,…:max taken> <boards,…:max taken> | start | block <process count> | tagged <count> | tag
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Kanban, validateConfig } from '@kanban-agents/core';
import { openStorage } from '../../dist/index.js';

const [configFile, startAt, number, action, ...args] = process.argv.slice(2);
// the test's config file: the boards, and root, the folder of the database
const { root, ...boards } = JSON.parse(fs.readFileSync(configFile, 'utf8'));
const config = validateConfig(boards);
const database = join(resolve(dirname(configFile), root), 'kanban.db');
// opened before the start, so every process only writes at the same moment
const storage = openStorage(database);
const kanban = new Kanban(storage, config);
const own = `DEV-${number}`;

const actions = {
    create: async () => {
        const ids = [];
        for (let i = 0; i < Number(args[0]); i++) {
            ids.push((await kanban.createTicket('DEV', { title: 'race', priority: 1 })).ticket.id);
        }
        return ids;
    },
    move: async () => {
        await kanban.move(args[0], args[1], { from: 'ready', author: `agent-${number}` });
        return 'moved';
    },
    pop: async () => (await kanban.pop(['DEV'], { maxTaken: args[0] && Number(args[0]) }))?.ticket.id ?? null,
    // odd processes pop from the first group of boards, even ones from the second
    'pop-boards': async () => {
        const [ids, max] = args[Number(number) % 2 === 1 ? 0 : 1].split(':');
        return (await kanban.pop(ids.split(','), { maxTaken: Number(max) }))?.ticket.id ?? null;
    },
    start: async () => {
        await kanban.move(own, 'in-progress');
        return 'started';
    },
    // every process creates tickets with its own tag, which search has to find
    tagged: async () => {
        for (let i = 0; i < Number(args[0]); i++) {
            await kanban.createTicket('DEV', { title: 'race', priority: 1, tags: { by: `p${number}` } });
        }
        return 'done';
    },
    // every process adds its own tag to the same ticket
    tag: async () => {
        await kanban.addTag('DEV-1', `p${number}`, 'x');
        return 'tagged';
    },
    block: async () => {
        await kanban.block(own, { ticket: `DEV-${Number(number) % Number(args[0]) + 1}` });
        return 'blocked';
    },
};

while (Date.now() < Number(startAt));

try {
    console.log(JSON.stringify(await actions[action]()));
} catch (error) {
    console.log(JSON.stringify(error.name));
} finally {
    await storage.close();
}
