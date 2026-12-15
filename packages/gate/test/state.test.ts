import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readHostConfig } from '#src/config';
import { GateStore } from '#src/state';
import { tempDir, testGate } from './support.js';

describe('the state lock', () => {
    it('lets requests made at once all be stored', async () => {
        const gate = testGate();
        const results = await Promise.all(Array.from({ length: 6 }, (_, i) => gate.request(`echo ${i}\n`)));

        expect(results.map((result) => result.code)).toEqual(Array(6).fill(0));
        expect(new Set(results.map((result) => result.id)).size).toBe(6);
        expect(gate.store.requests()).toHaveLength(6);
    });

    it('takes over a lock left by a process that is gone', async () => {
        const store = new GateStore(join(tempDir(), 'state'));
        // a pid that no longer runs
        const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
        fs.mkdirSync(join(store.dir, 'state.lock'));
        fs.writeFileSync(join(store.dir, 'state.lock', 'pid'), gone);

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

            expect(result.code).toBe(2);
            expect(result.stderr).toMatch(/busy with another request/);
            expect(gate.store.request(id)).toMatchObject({ state: 'finished', exitCode: null });
        } finally {
            release();
        }
    });
});

describe('root', () => {
    const path = process.env.PATH;
    afterEach(() => { process.env.PATH = path; });

    it('runs the script with sudo -n bash', async () => {
        const bin = tempDir();
        // a sudo that says how it was called, then runs the rest
        fs.writeFileSync(join(bin, 'sudo'), '#!/bin/sh\necho "sudo $*" | sed "s#/[^ ]*/script.sh#SCRIPT#"\nshift\nexec "$@"\n', { mode: 0o755 });
        process.env.PATH = `${bin}:${path}`;
        const gate = testGate();
        const { approve } = await gate.request('echo as root\n', 'root');

        const result = await gate.call(`run ${approve}`);

        expect(result).toMatchObject({ code: 0, stdout: 'sudo -n bash SCRIPT\nas root\n' });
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

    it('says when the file is missing or isn\'t JSON', () => {
        expect(() => readHostConfig(join(tempDir(), 'none.json'))).toThrow(/can't read/);

        const file = join(tempDir(), 'bad.json');
        fs.writeFileSync(file, '{');
        expect(() => readHostConfig(file)).toThrow(/can't read/);
    });
});
