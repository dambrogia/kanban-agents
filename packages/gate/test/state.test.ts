import { execFile, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { Message } from '@kanban-agents/notify';
import { readHostConfig, type HostConfig } from '#src/config';
import { GateStore } from '#src/state';
import { TestSink, tempDir, testGate, testRepo, wrongFor } from './support.js';

/** A pid that no longer runs. */
const gonePid = () => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);

describe('the state lock', () => {
    it('lets requests made at once all be stored', async () => {
        const gate = testGate();
        const results = await Promise.all(Array.from({ length: 5 }, (_, i) => gate.request(`echo ${i}\n`)));

        expect(results.map((result) => result.code)).toEqual(Array(5).fill(0));
        expect(new Set(results.map((result) => result.id)).size).toBe(5);
        expect(gate.store.requests()).toHaveLength(5);
    });

    it('takes over a lock left by a process that is gone', async () => {
        const store = new GateStore(join(tempDir(), 'state'));
        fs.mkdirSync(join(store.dir, 'state.lock'));
        fs.writeFileSync(join(store.dir, 'state.lock', 'pid'), String(gonePid()));

        expect(await store.locked(() => 'got it')).toBe('got it');
        expect(fs.existsSync(join(store.dir, 'state.lock'))).toBe(false);
    });

    it('waits for a lock that a live process holds, and gives up after a while', async () => {
        const store = new GateStore(join(tempDir(), 'state'));
        const release = await store.runLock(1_000);

        await expect(store.runLock(300)).rejects.toThrow(/busy with another request/);

        release();
        const again = await store.runLock(300);
        again();
    });

    it('refuses a run while another holds the run lock for too long, and records it', async () => {
        const gate = testGate();
        const { id, approve } = await gate.request('echo waited\n');
        const release = await gate.store.runLock(1_000);

        try {
            const result = await gate.call(`run ${approve}`);

            expect(result.code).toBe(125);
            expect(result.stderr).toMatch(/busy with another request/);
            expect(gate.store.request(id)).toMatchObject({ state: 'finished', exitCode: null, error: expect.stringMatching(/busy/), runner: null });
            expect(gate.sink.at('error').at(-1)).toContain(`${id} didn't run`);
        } finally {
            release();
        }
    });
});

describe('who a script runs as', () => {
    it('runs a user script as runAs with sudo -u, and a root one with sudo alone', async () => {
        const gate = testGate({ runAs: 'app' });
        const user = await gate.request('echo as app\n', 'user OPS-4');
        const root = await gate.request('echo as root\n', 'root');

        expect(gate.sink.at('action')[0]!.split('\n')[0]).toBe('stage · OPS-4 · as app, from 10.0.0.9');
        expect(gate.sink.at('action')[1]!.split('\n')[0]).toBe('stage · as root, from 10.0.0.9');

        expect(await gate.call(`run ${user.approve}`)).toMatchObject({ code: 0, stdout: 'as app\n' });
        expect(await gate.call(`run ${root.approve}`)).toMatchObject({ code: 0, stdout: 'as root\n' });
        expect(gate.sudo.calls()).toEqual(['-n -u app -- bash ./script.sh', '-n -- bash ./script.sh']);
    });
});

describe('a host without runAs', () => {
    it('runs a user script as the user the key logs in as, without sudo, and a root one with sudo', async () => {
        const gate = testGate({ runAs: undefined } as unknown as Partial<HostConfig>);
        const user = await gate.request('echo as me\n', 'user OPS-4');
        const root = await gate.request('echo as root\n', 'root');

        expect(gate.sink.at('action')[0]!.split('\n')[0]).toBe(`stage · OPS-4 · as ${userInfo().username}, from 10.0.0.9`);
        expect(await gate.call(`run ${user.approve}`)).toMatchObject({ code: 0, stdout: 'as me\n' });
        expect(await gate.call(`run ${root.approve}`)).toMatchObject({ code: 0, stdout: 'as root\n' });
        expect(gate.sudo.calls()).toEqual(['-n -- bash ./script.sh']);
    });
});

describe('a run that loses its connection', () => {
    it('goes on when its output can\'t be passed back, and records and reports the result', async () => {
        // only the run's connection breaks
        const broken = (command: string) => command.startsWith('run ') ? new Writable({ write(_chunk, _encoding, done) { done(new Error('EPIPE')); } }) : undefined;
        const gate = testGate({}, { stdout: broken });
        const { id, approve } = await gate.request('echo one\nsleep 0.2\necho two\nexit 3\n');

        expect((await gate.call(`run ${approve}`)).code).toBe(3);

        expect(gate.store.request(id)).toMatchObject({ state: 'finished', exitCode: 3, output: ['one', 'two'], error: null, runner: null });
        expect(gate.sink.at('error').at(-1)).toContain(`${id} finished with exit code 3`);
    });

    it('records a run that fails before its script starts, instead of leaving it running', async () => {
        const repo = testRepo();
        const commit = repo.commit({ 'deploy.sh': 'echo deploy\n' });
        const gate = testGate({ repo: { url: repo.bare, web: 'https://github.com/owner/product' } });
        await gate.call(`request-repo user ${commit} deploy.sh`);
        const request = gate.store.requests()[0]!;
        const approve = /Approve: (\S+)/.exec(gate.sink.at('action')[0]!)![1]!;
        // the mirror is gone, and the repository can't be fetched again
        fs.rmSync(join(gate.store.dir, 'repo.git'), { recursive: true });
        gate.config.repo!.url = join(tempDir(), 'missing.git');

        const run = await gate.call(`run ${approve}`);

        expect(run.code).toBe(125);
        expect(run.stderr).toMatch(/could not fetch the repository/);
        expect(gate.store.request(request.id)).toMatchObject({ state: 'finished', exitCode: null, error: expect.stringMatching(/could not fetch/) });
        expect(gate.sink.at('error').at(-1)).toContain(`${request.id} didn't run`);
        expect(gate.sudo.calls()).toEqual([]);
    });

    it('marks a run whose process is gone as finished, and status shows its output and error but not its process', async () => {
        const gate = testGate();
        const { id } = await gate.request();
        gate.store.save({ ...gate.store.request(id)!, state: 'running', runner: gonePid(), output: ['half way'] });

        const shown = JSON.parse((await gate.call(`status ${id}`)).stdout);

        expect(shown).toMatchObject({ state: 'finished', exitCode: null, error: 'the run stopped without finishing', output: ['half way'] });
        expect(shown).not.toHaveProperty('runner');

        // a run whose process still runs is left alone
        const other = await gate.request('echo other\n');
        gate.store.save({ ...gate.store.request(other.id)!, state: 'running', runner: process.pid });
        expect(JSON.parse((await gate.call(`status ${other.id}`)).stdout).state).toBe('running');
    });
});

describe('notifications and the state lock', () => {
    it('sends what it decided under the lock only after releasing it', async () => {
        const gate = testGate();
        const { approve } = await gate.request();
        const lockHeld: boolean[] = [];
        const watching = new (class extends TestSink {
            override async send(message: Message): Promise<void> {
                lockHeld.push(fs.existsSync(join(gate.store.dir, 'state.lock')));
                await super.send(message);
            }
        })('watching');
        gate.sinks.splice(0, gate.sinks.length, watching);

        for (let i = 0; i < 10; i++) {
            await gate.call(`run ${wrongFor(approve)}`);
        }

        expect(watching.at('warn')).toHaveLength(1);
        expect(lockHeld).toEqual([false]);
    });

    it('lets only one of two processes take over a stale lock', async () => {
        const dir = join(tempDir(), 'state');
        const store = new GateStore(dir);
        fs.mkdirSync(join(dir, 'state.lock'));
        fs.writeFileSync(join(dir, 'state.lock', 'pid'), String(gonePid()));
        const log = join(dir, 'log');
        const state = fileURLToPath(new URL('../dist/state.js', import.meta.url));
        // each writes start and end around a pause while it holds the lock: held by one, they never interleave
        const script = `
            import * as fs from 'node:fs';
            import { GateStore } from ${JSON.stringify(state)};
            const store = new GateStore(${JSON.stringify(store.dir)});
            await store.locked(async () => {
                fs.appendFileSync(${JSON.stringify(log)}, 'start ' + process.pid + '\\n');
                await new Promise((resolve) => setTimeout(resolve, 300));
                fs.appendFileSync(${JSON.stringify(log)}, 'end ' + process.pid + '\\n');
            });
        `;
        const run = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', script]);

        await Promise.all([run(), run(), run()]);

        const lines = fs.readFileSync(log, 'utf8').trimEnd().split('\n');
        expect(lines).toHaveLength(6);

        for (let i = 0; i < lines.length; i += 2) {
            expect(lines[i]!.startsWith('start ')).toBe(true);
            expect(lines[i + 1]).toBe(lines[i]!.replace('start', 'end'));
        }
    });
});

describe('the host config', () => {
    const write = (config: unknown) => {
        const file = join(tempDir(), 'config.json');
        fs.writeFileSync(file, JSON.stringify(config));
        return file;
    };
    const telegram = { type: 'telegram', levels: ['action', 'critical'], botTokenEnv: 'TELEGRAM_BOT_TOKEN', chatIdEnv: 'TELEGRAM_CHAT_ID' };

    it('reads a config, with defaults and names for the sinks', () => {
        const config = readHostConfig(write({ host: 'stage', notify: [telegram, { type: 'command', levels: ['info'], run: 'true' }], env: { TELEGRAM_BOT_TOKEN: 'x' } }));

        expect(config.expiryHours).toBe(48);
        expect(config.limits).toEqual({ wrongPerRequest: 10, wrongPerDay: 30, maxPending: 5, codesPerHour: 10 });
        expect(config.runAs).toBeUndefined();
        expect(config.notify.map((sink) => sink.name)).toEqual(['telegram-1', 'command-2']);
        expect(config.env).toEqual({ TELEGRAM_BOT_TOKEN: 'x' });
    });

    it('refuses a config without a sink for codes, a host, or with a bad sink', () => {
        expect(() => readHostConfig(write({ host: 'stage', notify: [{ type: 'command', levels: ['info'], run: 'true' }] }))).toThrow(/must take the action level/);
        expect(() => readHostConfig(write({ notify: [telegram] }))).toThrow(/host/);
        expect(() => readHostConfig(write({ host: 'stage', notify: [] }))).toThrow(/notify/);
        expect(() => readHostConfig(write({ host: 'stage', notify: [{ ...telegram, botTokenEnv: 'lower-case' }] }))).toThrow(/environment variable/);
        expect(() => readHostConfig(write({ host: 'stage', notify: [{ type: 'pager', levels: ['action'] }] }))).toThrow(/invalid/);
        expect(() => readHostConfig(write({ host: 'stage', notify: [telegram], extra: true }))).toThrow(/invalid/);
        expect(() => readHostConfig(write({ host: 'stage', notify: [telegram], repo: { url: 'x', web: 'not a url' } }))).toThrow(/repo/);
    });

    it('takes limits, filling in the ones left out, and refuses ones out of range', () => {
        expect(readHostConfig(write({ host: 'stage', notify: [telegram], limits: { wrongPerDay: 300 } })).limits)
            .toEqual({ wrongPerRequest: 10, wrongPerDay: 300, maxPending: 5, codesPerHour: 10 });

        for (const limits of [{ wrongPerRequest: 101 }, { wrongPerDay: 1001 }, { maxPending: 0 }, { codesPerHour: 1.5 }, { other: 1 }]) {
            expect(() => readHostConfig(write({ host: 'stage', notify: [telegram], limits })), JSON.stringify(limits)).toThrow(/limits/);
        }
    });

    it('says when the file is missing or isn\'t JSON', () => {
        expect(() => readHostConfig(join(tempDir(), 'none.json'))).toThrow(/can't read/);

        const file = join(tempDir(), 'bad.json');
        fs.writeFileSync(file, '{');
        expect(() => readHostConfig(file)).toThrow(/can't read/);
    });
});
