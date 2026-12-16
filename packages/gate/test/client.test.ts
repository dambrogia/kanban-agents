import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { runClient } from '#src/client';
import { codeIn, collector, emptyStdin, fakeSudo, git, tempDir, testRepo } from './support.js';

const BUNDLE = fileURLToPath(new URL('../dist/gate.mjs', import.meta.url));

/** A fake ssh that records its arguments and stdin, and answers ok. */
function recordingSsh() {
    const dir = tempDir();
    const ssh = join(dir, 'ssh');
    fs.writeFileSync(ssh, `#!/bin/sh\nprintf '%s\\n' "$@" > ${dir}/args\ncat > ${dir}/stdin\necho ok\n`, { mode: 0o755 });
    fs.writeFileSync(join(dir, 'hosts.json'), JSON.stringify({ stage: 'deploy@stage.example.com', prod: 'deploy@prod.example.com' }));

    return {
        env: { PATH: process.env.PATH, HOME: dir, KANBAN_GATE_SSH: ssh, KANBAN_GATE_HOSTS: join(dir, 'hosts.json'), KANBAN_GATE_KEY: join(dir, 'key') } as NodeJS.ProcessEnv,
        args: () => fs.readFileSync(join(dir, 'args'), 'utf8').trimEnd().split('\n'),
        stdin: () => fs.readFileSync(join(dir, 'stdin'), 'utf8'),
    };
}

async function client(args: string[], env: NodeJS.ProcessEnv, cwd = process.cwd()) {
    const out = collector();
    const err = collector();
    const code = await runClient({ args, env, stdin: emptyStdin(), stdout: out.stream, stderr: err.stream, cwd });
    return { code, stdout: out.text(), stderr: err.text() };
}

describe('the client', () => {
    it('sends a command over ssh with the gate key only, and no prompts', async () => {
        const ssh = recordingSsh();
        const result = await client(['stage', 'status', 'cm3'], ssh.env);

        expect(result).toMatchObject({ code: 0, stdout: 'ok\n' });
        expect(ssh.args()).toEqual(['-i', ssh.env.KANBAN_GATE_KEY, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=30', 'deploy@stage.example.com', 'status cm3']);
    });

    it('sends -c as the script on stdin, with the ticket from KANBAN_TICKET unless --ticket is given', async () => {
        const ssh = recordingSsh();

        await client(['stage', 'request', '-c', 'systemctl restart app'], { ...ssh.env, KANBAN_TICKET: 'OPS-4' });
        expect(ssh.args().at(-1)).toBe('request user OPS-4');
        expect(ssh.stdin()).toBe('systemctl restart app\n');

        await client(['prod', 'request', '--root', '--ticket', 'OPS-9', '-c', 'id'], { ...ssh.env, KANBAN_TICKET: 'OPS-4' });
        expect(ssh.args().slice(-2)).toEqual(['deploy@prod.example.com', 'request root OPS-9']);

        await client(['stage', 'request', '-c', 'id'], ssh.env);
        expect(ssh.args().at(-1)).toBe('request user');
    });

    it('takes a code as people type it, without spaces', async () => {
        const ssh = recordingSsh();

        await client(['stage', 'run', 'cm3 m9sk'], ssh.env);

        expect(ssh.args().at(-1)).toBe('run cm3m9sk');
    });

    it('refuses usage errors with exit code 1, before calling ssh', async () => {
        const ssh = recordingSsh();

        for (const args of [[], ['stage'], ['stage', 'deploy'], ['stage', 'run'], ['stage', 'run', 'a;b'], ['stage', 'request'],
            ['stage', 'request', '--bogus'], ['stage', 'request', '-c', 'id', '-'], ['stage', 'request', '--ticket', 'ops-4', '-c', 'id'],
            ['stage', 'reset', 'a', 'b'], ['stage', 'status', '$(id)']]) {
            const result = await client(args, ssh.env);
            expect(result.code, args.join(' ')).toBe(1);
            expect(result.stderr).toMatch(/^error: /);
        }

        expect(fs.existsSync(join(ssh.env.HOME!, 'args'))).toBe(false);
    });

    it('names the hosts it knows when given another', async () => {
        const ssh = recordingSsh();
        const result = await client(['dev', 'status', 'CM3'], ssh.env);

        expect(result.code).toBe(1);
        expect(result.stderr).toMatch(/no host dev in .*hosts.json: it has stage, prod/);

        expect((await client(['stage', 'status', 'CM3'], { ...ssh.env, KANBAN_GATE_HOSTS: join(ssh.env.HOME!, 'none.json') })).stderr).toMatch(/can't read the hosts file/);
    });

    it('requests a script committed on origin/main, by its commit', async () => {
        const ssh = recordingSsh();
        const repo = testRepo();
        const commit = repo.commit({ 'scripts/deploy.sh': 'echo deploy\n' });

        const result = await client(['stage', 'request', '--repo', 'scripts/deploy.sh', '--ticket', 'OPS-4'], ssh.env, repo.work);

        expect(result.code).toBe(0);
        expect(ssh.args().at(-1)).toBe(`request-repo user ${commit} scripts/deploy.sh OPS-4`);
    });

    it('refuses a script that isn\'t on origin/main', async () => {
        const ssh = recordingSsh();
        const repo = testRepo();
        repo.commit({ 'scripts/deploy.sh': 'echo deploy\n' });
        repo.commit({ 'scripts/new.sh': 'echo new\n' }, 'side');
        // committed locally, not pushed
        fs.writeFileSync(join(repo.work, 'local.sh'), 'echo local\n');
        git(repo.work, 'add', 'local.sh');
        git(repo.work, 'commit', '-q', '-m', 'local');

        for (const path of ['scripts/new.sh', 'local.sh']) {
            const result = await client(['stage', 'request', '--repo', path], ssh.env, repo.work);
            expect(result.code).toBe(1);
            expect(result.stderr).toMatch(/is not on origin\/main/);
            // not a usage error: the usage would bury it
            expect(result.stderr).not.toMatch(/Usage:/);
        }

        expect((await client(['stage', 'request', '--repo', '../x.sh'], ssh.env, repo.work)).stderr).toMatch(/must be relative/);
        expect(fs.existsSync(join(ssh.env.HOME!, 'args'))).toBe(false);
    });
});

describe('end to end, through a fake ssh to the bundled gate', () => {
    /** A host: the bundle as the forced command, with a sink that writes messages to a file. */
    function fakeHost() {
        const dir = tempDir();
        const ssh = join(dir, 'ssh');
        const sent = join(dir, 'sent.txt');
        fs.writeFileSync(join(dir, 'config.json'), JSON.stringify({
            host: 'stage',
            notify: [{ type: 'command', levels: ['info', 'action', 'warn', 'error', 'critical'], run: `printf '%s\\n---\\n' "$KANBAN_NOTIFY_MESSAGE" >> ${sent}` }],
        }));
        // like sshd with a forced command: the last argument becomes SSH_ORIGINAL_COMMAND
        fs.writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\nSSH_ORIGINAL_COMMAND="$last" SSH_CLIENT="10.1.2.3 5555 22" KANBAN_GATE_CONFIG=${dir}/config.json KANBAN_GATE_STATE=${dir}/state exec "${process.execPath}" ${BUNDLE} host\n`, { mode: 0o755 });
        fs.writeFileSync(join(dir, 'hosts.json'), JSON.stringify({ stage: 'deploy@stage' }));
        // the host runs scripts through sudo, found on its PATH
        const sudo = fakeSudo();
        fs.renameSync(sudo.sudo, join(dir, 'sudo'));

        const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, KANBAN_GATE_SSH: ssh, KANBAN_GATE_HOSTS: join(dir, 'hosts.json'), KANBAN_TICKET: '' };
        const gate = async (...args: string[]) => {
            try {
                const { stdout, stderr } = await promisify(execFile)(process.execPath, [BUNDLE, ...args], { env });
                return { code: 0, stdout, stderr };
            } catch (error) {
                const failed = error as { code: number; stdout: string; stderr: string };
                return { code: failed.code, stdout: failed.stdout, stderr: failed.stderr };
            }
        };

        return { gate, sudoCalls: sudo.calls, sent: () => fs.existsSync(sent) ? fs.readFileSync(sent, 'utf8') : '' };
    }

    it('requests, runs once with the code, and refuses it again', async () => {
        const host = fakeHost();

        const requested = await host.gate('stage', 'request', '--ticket', 'OPS-4', '-c', 'echo from the host; exit 4');
        expect(requested.code).toBe(0);
        const id = requested.stdout.trim();
        // no runAs: as the user the key logs in as, without sudo
        expect(host.sent()).toContain(`stage · OPS-4 · as ${userInfo().username}`);
        expect(host.sent()).toContain(', from 10.1.2.3');
        const code = codeIn(host.sent());
        expect(code.startsWith(`${id}-`)).toBe(true);

        const run = await host.gate('stage', 'run', code);
        expect(run).toMatchObject({ code: 4, stdout: 'from the host\n' });
        expect(host.sudoCalls()).toEqual([]);
        expect(host.sent()).toContain(`${id} finished with exit code 4`);

        const again = await host.gate('stage', 'run', code);
        expect(again.code).toBe(125);
        expect(again.stderr).toMatch(/REFUSED: .*a code runs once/);

        expect(JSON.parse((await host.gate('stage', 'status', id)).stdout)).toMatchObject({ id, state: 'finished', exitCode: 4 });
    });

    it('refuses a wrong code with exit code 125', async () => {
        const host = fakeHost();
        await host.gate('stage', 'request', '-c', 'echo hi');

        const result = await host.gate('stage', 'run', 'ZZZ-0000');

        expect(result.code).toBe(125);
        expect(result.stderr).toMatch(/REFUSED: that code doesn't match any request/);
    });

    it('refuses everything when the host config is missing', async () => {
        const dir = tempDir();
        fs.writeFileSync(join(dir, 'ssh'), `#!/bin/sh\nKANBAN_GATE_CONFIG=${dir}/none.json KANBAN_GATE_STATE=${dir}/state SSH_ORIGINAL_COMMAND=status exec "${process.execPath}" ${BUNDLE} host\n`, { mode: 0o755 });
        fs.writeFileSync(join(dir, 'hosts.json'), JSON.stringify({ stage: 'deploy@stage' }));

        const result = await promisify(execFile)(process.execPath, [BUNDLE, 'stage', 'status', 'CM3'], { env: { ...process.env, KANBAN_GATE_SSH: join(dir, 'ssh'), KANBAN_GATE_HOSTS: join(dir, 'hosts.json') } })
            .catch((error: { code: number; stderr: string }) => error);

        expect(result).toMatchObject({ code: 125 });
        expect((result as { stderr: string }).stderr).toMatch(/REFUSED: can't read/);
    });

    it('prints its usage with --help', async () => {
        const result = await promisify(execFile)(process.execPath, [BUNDLE, '--help']);

        expect(result.stdout).toMatch(/kanban-gate <host> request/);
        expect(result.stdout).toMatch(/125 the host refused, 255 ssh failed, 1 a usage error, or the request couldn't be put together/);
    });
});
