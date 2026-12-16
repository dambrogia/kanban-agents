import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '#src/config';
import { notify } from '#src/hooks';
import { tick } from '#src/tick';
import { product } from './support/product.js';

const savedPath = process.env.PATH;

afterEach(() => {
    process.env.PATH = savedPath;
    delete process.env.SUDO_LOG;
});

/** Stands in for sudo: checks the options the dispatcher has to pass, logs them, and runs what follows --. */
const FAKE_SUDO = `#!/bin/sh
printf '%s\\n' "$*" >> "$SUDO_LOG"
[ "$1" = "-n" ] && [ "$2" = "-H" ] && [ "$3" = "-u" ] || exit 99
case "$5" in --preserve-env=*) ;; *) exit 98 ;; esac
[ "$6" = "--" ] || exit 97
shift 6
exec "$@"
`;

describe('runAs', () => {
    it('runs the agent through sudo as that user, with the run\'s variables in its environment, not on the command line', async () => {
        const p = await product({ runAs: 'agent-dev' });
        const bin = join(p.config.stateDir, 'fake-bin');
        const seen = join(p.config.stateDir, 'agent-env.json');
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(join(bin, 'sudo'), FAKE_SUDO, { mode: 0o755 });
        process.env.PATH = `${bin}:${process.env.PATH}`;
        process.env.SUDO_LOG = join(p.config.stateDir, 'sudo.log');

        p.prompt('todo', 'ready', `DO: env ${seen}`, 'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await tick(p.config, { wait: true });

        const line = fs.readFileSync(process.env.SUDO_LOG, 'utf8').trim();
        expect(line).toMatch(/^-n -H -u agent-dev --preserve-env=\S*KANBAN_TOKEN\S* -- /);
        expect(line).toContain('KANBAN_TICKET_DIR');
        // sudo sets PATH itself, and refuses it when sudoers has a secure_path
        expect(line).not.toMatch(/--preserve-env=(\S*,)?PATH[,\s]/);

        // the agent got its own token through the environment, and no token is on the command line
        const env = JSON.parse(fs.readFileSync(seen, 'utf8'));
        expect(env.KANBAN_TOKEN).toMatch(/^kanban_/);
        expect(env.KANBAN_TOKEN).not.toBe(p.dispatcher);
        expect(line).not.toContain(env.KANBAN_TOKEN);
        expect(line).not.toContain(p.dispatcher);
        expect(env.argv.join(' ')).not.toContain('kanban_');
        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'in-progress' });
    });

    it('runs the notify hook as the dispatcher, from the config\'s folder', async () => {
        const p = await product({ runAs: 'agent-dev' });
        const bin = join(p.config.stateDir, 'fake-bin');
        const where = join(p.config.stateDir, 'notify-cwd');
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(join(bin, 'sudo'), FAKE_SUDO, { mode: 0o755 });
        process.env.PATH = `${bin}:${process.env.PATH}`;
        process.env.SUDO_LOG = join(p.config.stateDir, 'sudo.log');
        p.hook('notify', `pwd > ${where}`);

        await notify(loadConfig(p.config.file), 'warn', 'a test', { fallback: true });

        expect(fs.existsSync(process.env.SUDO_LOG)).toBe(false);
        expect(fs.realpathSync(fs.readFileSync(where, 'utf8').trim())).toBe(fs.realpathSync(dirname(p.config.file)));
    });
});
