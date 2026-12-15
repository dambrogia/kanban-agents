import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '#src/config';
import { notify } from '#src/hooks';
import { tick } from '#src/tick';
import { product, type Product } from './support/product.js';

const run = (p: Product) => tick(p.config, { wait: true });
const saved = { ...process.env };

afterEach(() => {
    for (const name of ['SECRET_CLOUD_KEY', 'ANTHROPIC_API_KEY', 'SUDO_LOG', 'HOME', 'PATH']) {
        if (saved[name] === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = saved[name];
        }
    }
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

describe("the agent's and the hooks' environment", () => {
    it("has the basics, passEnv and the run's variables, but not the rest of the dispatcher's", async () => {
        const p = await product();
        const seen = join(p.config.stateDir, 'seen');
        fs.mkdirSync(seen, { recursive: true });
        process.env.SECRET_CLOUD_KEY = 'cloud-secret';
        process.env.ANTHROPIC_API_KEY = 'anthropic-key';
        p.hook('setup', `env > ${seen}/setup.env`);
        p.hook('after', `env > ${seen}/after.env`);
        p.hook('afterMerge', `env > ${seen}/after-merge.env`);
        p.hook('notify', `echo "token=[$KANBAN_TOKEN] secret=[$SECRET_CLOUD_KEY]" >> ${seen}/notify.log`);
        p.prompt('todo', 'ready', `DO: env-all ${seen}/agent.json`, 'DO: write work.txt done', 'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        const agent = JSON.parse(fs.readFileSync(join(seen, 'agent.json'), 'utf8'));
        expect(agent).toMatchObject({ ANTHROPIC_API_KEY: 'anthropic-key', KANBAN_TICKET: 'DEV-1', KANBAN_TOKEN: expect.stringMatching(/^kanban_/) });
        expect(agent.KANBAN_TOKEN).not.toBe(p.dispatcher);
        expect(agent).not.toHaveProperty('SECRET_CLOUD_KEY');
        expect(agent.PATH).toBe(process.env.PATH);

        for (const hook of ['setup', 'after', 'after-merge']) {
            const env = fs.readFileSync(join(seen, `${hook}.env`), 'utf8');
            expect(env).toContain('ANTHROPIC_API_KEY=anthropic-key');
            expect(env).not.toContain('cloud-secret');
            expect(env).not.toContain(p.dispatcher);
        }

        // afterMerge runs the merged code without a token; the notify hook, the fallback while the server is down, is the
        // dispatcher's own, but without its token
        expect(fs.readFileSync(join(seen, 'after-merge.env'), 'utf8')).toMatch(/^KANBAN_TOKEN=$/m);
        expect(fs.existsSync(join(seen, 'notify.log'))).toBe(false);
        await notify(loadConfig(p.config.file), 'warn', 'a test', { fallback: true });
        expect(fs.readFileSync(join(seen, 'notify.log'), 'utf8').trim()).toBe('token=[] secret=[cloud-secret]');
    });

    it('stops a setup hook that runs longer than hookTimeoutMinutes', async () => {
        const p = await product({ hookTimeoutMinutes: 0.01 });
        p.hook('setup', 'sleep 5');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        const started = Date.now();
        await run(p);

        expect(Date.now() - started).toBeLessThan(4500);
        const abort = p.cli('ticket', 'view', 'DEV-1').log.find((entry: { type: string }) => entry.type === 'abort');
        expect(abort.reason).toMatch(/the setup hook failed/);
    });

    it('runs the setup, after and afterMerge hooks through the same sudo as the agent, with runAs', async () => {
        const p = await product({ runAs: 'agent-dev' });
        const bin = join(p.config.stateDir, 'fake-bin');
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(join(bin, 'sudo'), FAKE_SUDO, { mode: 0o755 });
        process.env.PATH = `${bin}:${process.env.PATH}`;
        process.env.SUDO_LOG = join(p.config.stateDir, 'sudo.log');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');
        await run(p);

        const lines = fs.readFileSync(process.env.SUDO_LOG, 'utf8').trim().split('\n');
        expect(lines).toHaveLength(4);
        expect(lines[0]).toMatch(/^-n -H -u agent-dev --preserve-env=\S+ -- \/bin\/sh -c echo "setup /);
        expect(lines[1]).toMatch(/fake-claude\.mjs/);
        expect(lines[2]).toMatch(/^-n -H -u agent-dev --preserve-env=\S+ -- \/bin\/sh -c echo "after /);
        expect(lines[3]).toMatch(/^-n -H -u agent-dev --preserve-env=\S+ -- \/bin\/sh -c echo "afterMerge /);
        expect(lines.join('\n')).not.toContain(p.dispatcher);
        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'in-progress' });
    });
});

describe('the server', () => {
    it("is found through url in the config alone, with only the token in the environment", async () => {
        const p = await product();
        const config = JSON.parse(fs.readFileSync(p.config.file, 'utf8'));
        fs.writeFileSync(p.config.file, JSON.stringify({ ...config, url: p.url }));
        p.config = loadConfig(p.config.file);
        p.prompt('todo', 'ready', 'DO: move in-progress');
        p.cli('ticket', 'new', 'DEV', '--title', 'a', '--priority', '1', '--status', 'ready');

        // no KANBAN_URL, and a HOME without client.json
        delete process.env.KANBAN_URL;
        process.env.HOME = fs.mkdtempSync(join(tmpdir(), 'kanban-home-'));

        expect(await run(p)).toMatchObject({ started: ['DEV-1'] });
        expect(p.cli('ticket', 'view', 'DEV-1')).toMatchObject({ status: 'in-progress' });
    });
});
