import * as fs from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TestSink, codeIn, testGate, wrongFor } from './support.js';

const HOUR = 3_600_000;

describe('request', () => {
    it('stores a script, prints its ID, and sends the owner a code for it', async () => {
        const gate = testGate();
        const result = await gate.request('echo hello\n', 'user OPS-4');

        expect(result.code).toBe(0);
        expect(result.id).toMatch(/^[0-9A-Z]{3}$/);
        expect(result.approve.startsWith(`${result.id}-`)).toBe(true);

        const [message] = gate.sink.at('action');
        const lines = message!.split('\n');
        expect(lines[0]).toBe(`stage · OPS-4 · as ${userInfo().username}, from 10.0.0.9`);
        // the code is near the top, so a message cut to fit still has it
        expect(lines[1]).toBe(`Approve: ${result.approve}   (expires 2026-06-17 12:00 UTC)`);
        expect(message).toContain('echo hello');
        expect(gate.sink.messages[0]!.ticket).toBe('OPS-4');
    });

    it('says root when it runs as root, and works without a ticket', async () => {
        const gate = testGate();
        const result = await gate.request('id\n', 'root');

        expect(result.code).toBe(0);
        expect(gate.sink.at('action')[0]!.split('\n')[0]).toBe('stage · as root, from 10.0.0.9');
        expect(gate.store.request(result.id)!.ticket).toBeNull();
    });

    it('keeps secrets only as hashes', async () => {
        const gate = testGate();
        const { approve } = await gate.request();
        const secret = approve.split('-')[1]!;

        const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true })
            .flatMap((entry) => entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]);

        for (const file of files(gate.store.dir)) {
            expect(fs.readFileSync(file, 'utf8')).not.toContain(secret);
        }
    });

    it('refuses scripts that are empty, too long, or have more than printable ASCII', async () => {
        const gate = testGate();

        expect((await gate.call('request user', '')).stderr).toMatch(/REFUSED: the script is empty/);
        expect((await gate.call('request user', '  \n\t\n')).code).toBe(2);
        expect((await gate.call('request user', `${'x'.repeat(3_001)}`)).stderr).toMatch(/at most 3000 bytes/);
        expect((await gate.call('request user', 'echo é\n')).stderr).toMatch(/printable ASCII/);
        expect((await gate.call('request user', 'echo \x1b[2J\n')).stderr).toMatch(/printable ASCII/);
        expect((await gate.call('request user', 'echo a\r\n')).code).toBe(2);
        expect(gate.store.requests()).toEqual([]);
        expect(gate.sink.messages).toEqual([]);

        // 3000 bytes of tabs, newlines and printable ASCII is fine
        expect((await gate.call('request user', `${'echo\tx\n'.repeat(428)}#xxx`.slice(0, 3_000))).code).toBe(0);
    });

    it('refuses a bad mode, ticket or command', async () => {
        const gate = testGate();

        expect((await gate.call('request admin', 'id\n')).stderr).toMatch(/give user or root/);
        expect((await gate.call('request', 'id\n')).code).toBe(2);
        expect((await gate.call('request user ops-4', 'id\n')).stderr).toMatch(/must look like OPS-12/);
        expect((await gate.call('request user OPS-4 extra', 'id\n')).code).toBe(2);
        expect((await gate.call('rm -rf /')).stderr).toMatch(/unknown command/);
        expect((await gate.call('')).code).toBe(2);
        expect(gate.store.requests()).toEqual([]);
    });

    it('gives the same request back while it waits, without sending its code again', async () => {
        const gate = testGate();
        const first = await gate.request('echo same\n');
        const second = await gate.request('echo same\n');

        expect(second.code).toBe(0);
        expect(second.id).toBe(first.id);
        expect(second.stderr).toMatch(/already waiting for approval/);
        expect(gate.sink.at('action')).toHaveLength(1);
        expect(gate.store.requests()).toHaveLength(1);

        // as root, or for another script, it is another request
        expect((await gate.request('echo same\n', 'root')).id).not.toBe(first.id);
        expect((await gate.request('echo other\n')).id).not.toBe(first.id);
    });

    it('stores nothing when no sink gets the code', async () => {
        const gate = testGate();
        gate.sink.fail = true;

        const result = await gate.call('request user', 'echo hi\n');

        expect(result.code).toBe(2);
        expect(result.stderr).toMatch(/could not be sent to the owner/);
        expect(gate.store.requests()).toEqual([]);
    });

    it('sends through the sinks that work when another fails', async () => {
        const gate = testGate();
        const broken = new TestSink('broken');
        broken.fail = true;
        gate.sinks.unshift(broken);

        const result = await gate.request();

        expect(result.code).toBe(0);
        expect(result.stderr).toMatch(/broken didn't get the message/);
        expect(gate.sink.at('action')).toHaveLength(1);
    });

    it('only sends codes to sinks that take the action level', async () => {
        const gate = testGate();
        const quiet = new TestSink('quiet', ['critical']);
        gate.sinks.push(quiet);

        await gate.request();

        expect(quiet.messages).toEqual([]);
    });
});

describe('run', () => {
    it('runs the request once, passing its output and exit code on, and reports the result', async () => {
        const gate = testGate();
        const { id, approve } = await gate.request('echo out\necho err >&2\nexit 3\n');

        const result = await gate.call(`run ${approve}`);

        expect(result.code).toBe(3);
        expect(result.stdout).toContain('out\n');
        expect(result.stdout).toContain('err\n');

        const report = gate.sink.at('error')[0]!;
        expect(report).toContain(`stage · OPS-4: ${id} finished with exit code 3`);
        expect(report).toContain('out');
        expect(gate.store.request(id)).toMatchObject({ state: 'finished', exitCode: 3 });

        const again = await gate.call(`run ${approve}`);
        expect(again.code).toBe(2);
        expect(again.stderr).toMatch(/is finished, with exit code 3: a code runs once/);
    });

    it('reports a run that succeeds as info, with its last 20 lines', async () => {
        const gate = testGate();
        const { approve } = await gate.request('for i in $(seq 1 30); do echo line$i; done\n');

        expect((await gate.call(`run ${approve}`)).code).toBe(0);

        const report = gate.sink.at('info')[0]!;
        expect(report).toContain('finished with exit code 0');
        expect(report).toContain('line30');
        expect(report).toContain('line11');
        expect(report).not.toContain('line10\n');
    });

    it('takes the code as people type it', async () => {
        const gate = testGate();
        const { approve } = await gate.request('exit 0\n');

        expect((await gate.call(`run ${approve.toLowerCase().replace('-', '')}`)).code).toBe(0);
    });

    it('refuses a request that expired', async () => {
        const gate = testGate({ expiryHours: 2 });
        const { id, approve } = await gate.request();

        gate.advance(2 * HOUR);
        const result = await gate.call(`run ${approve}`);

        expect(result.code).toBe(2);
        expect(result.stderr).toMatch(/is expired/);
        expect(gate.store.request(id)!.state).toBe('expired');
    });

    it('refuses a cancelled request', async () => {
        const gate = testGate();
        const { id, approve } = await gate.request();

        expect((await gate.call(`cancel ${id.toLowerCase()}`)).stdout).toBe('cancelled\n');
        expect((await gate.call(`run ${approve}`)).stderr).toMatch(/is cancelled/);
        // only pending requests can be cancelled
        expect((await gate.call(`cancel ${id}`)).stderr).toMatch(/is cancelled, so it can't be cancelled/);
        expect((await gate.call('cancel ZZZ')).stderr).toMatch(/no request ZZZ/);
    });

    it('kills a request after 3 wrong codes, and says so', async () => {
        const gate = testGate();
        const { id, approve } = await gate.request();
        const wrong = wrongFor(approve);

        expect((await gate.call(`run ${wrong}`)).stderr).toMatch(/REFUSED: wrong code$/m);
        expect((await gate.call(`run ${wrong}`)).stderr).toMatch(/REFUSED: wrong code$/m);
        expect((await gate.call(`run ${wrong}`)).stderr).toMatch(/is dead after 3 wrong codes/);

        expect(gate.store.request(id)).toMatchObject({ state: 'dead', wrong: 3 });
        expect(gate.sink.at('warn')[0]).toContain(`request ${id} is dead after 3 wrong codes, from 10.0.0.9`);
        // even the right code is refused now
        expect((await gate.call(`run ${approve}`)).stderr).toMatch(/is dead/);
    });

    it('counts codes that match no request against the gate', async () => {
        const gate = testGate();

        expect((await gate.call('run ZZZ-0000')).stderr).toMatch(/doesn't match any request/);
        expect((await gate.call('run not-a-code')).stderr).toMatch(/doesn't match any request/);
        expect(gate.store.gate().failures).toHaveLength(2);
    });

    it('runs from a temporary folder that is removed afterwards', async () => {
        const gate = testGate();
        const { approve } = await gate.request('pwd\ntest -f script.sh\n');

        const result = await gate.call(`run ${approve}`);

        expect(result.code).toBe(0);
        expect(fs.existsSync(result.stdout.trim())).toBe(false);
    });
});

describe('the lockout', () => {
    /** Gives n wrong codes for requests that don't exist. */
    const wrongCodes = async (gate: ReturnType<typeof testGate>, n: number) => {
        for (let i = 0; i < n; i++) {
            await gate.call('run ZZZ-0000');
        }
    };

    it('locks the gate after 10 wrong codes in a day, and refuses everything but reset', async () => {
        const gate = testGate();
        const { id, approve } = await gate.request();

        await wrongCodes(gate, 10);

        expect(gate.store.gate().lockedAt).toBe('2026-06-15T12:00:00.000Z');
        expect(gate.sink.at('critical')[0]).toContain('the gate is locked after 10 wrong codes in a day');

        for (const command of [`run ${approve}`, `status ${id}`, `cancel ${id}`, 'request user']) {
            const result = await gate.call(command, 'echo hi\n');
            expect(result.code).toBe(2);
            expect(result.stderr).toMatch(/the gate is locked since/);
        }

        // the critical message is sent once
        await wrongCodes(gate, 1);
        expect(gate.sink.at('critical')).toHaveLength(1);
    });

    it('forgets wrong codes after a day', async () => {
        const gate = testGate();

        await wrongCodes(gate, 9);
        gate.advance(24 * HOUR);
        await wrongCodes(gate, 1);

        expect(gate.store.gate().lockedAt).toBeNull();
        expect(gate.store.gate().failures).toHaveLength(1);
    });

    it('unlocks with a reset code, sent at most once an hour', async () => {
        const gate = testGate();
        await wrongCodes(gate, 10);

        const asked = await gate.call('reset');
        expect(asked).toMatchObject({ code: 0, stdout: 'sent\n' });
        const message = gate.sink.at('action').at(-1)!;
        const code = /unlock the gate with (RST-[0-9A-Z]{4})/.exec(message)?.[1];
        expect(code).toBeDefined();

        // another isn't sent within the hour
        expect((await gate.call('reset')).stderr).toMatch(/a reset code was sent at/);

        expect((await gate.call(`reset ${code!.toLowerCase()}`)).stdout).toBe('unlocked\n');
        expect(gate.store.gate()).toMatchObject({ failures: [], lockedAt: null, reset: null });
        expect(gate.sink.at('warn').at(-1)).toContain('the gate is unlocked');

        // and it works again
        expect((await gate.request('echo back\n')).code).toBe(0);
    });

    it('voids a reset code after 3 wrong ones, and lets another be asked for after an hour', async () => {
        const gate = testGate();
        await wrongCodes(gate, 10);
        await gate.call('reset');
        const code = /(RST-[0-9A-Z]{4})/.exec(gate.sink.at('action').at(-1)!)![1]!;
        const wrong = wrongFor(code);

        expect((await gate.call(`reset ${wrong}`)).stderr).toMatch(/REFUSED: wrong code$/m);
        expect((await gate.call('reset ABC-0000')).stderr).toMatch(/REFUSED: wrong code$/m);
        expect((await gate.call(`reset ${wrong}`)).stderr).toMatch(/the reset code is void/);
        expect((await gate.call(`reset ${code}`)).stderr).toMatch(/no reset code is valid/);
        expect(gate.store.gate().lockedAt).not.toBeNull();

        // voiding doesn't let another be asked for sooner, which would allow endless guesses
        expect((await gate.call('reset')).stderr).toMatch(/a reset code was sent at/);
        gate.advance(HOUR);
        expect((await gate.call('reset')).code).toBe(0);
        const fresh = /(RST-[0-9A-Z]{4})/.exec(gate.sink.at('action').at(-1)!)![1]!;
        expect((await gate.call(`reset ${fresh}`)).code).toBe(0);
    });

    it('refuses a reset code that expired, and reset while unlocked', async () => {
        const gate = testGate();

        expect((await gate.call('reset')).stderr).toMatch(/the gate isn't locked/);
        expect((await gate.call('reset RST-0000')).stderr).toMatch(/the gate isn't locked/);

        await wrongCodes(gate, 10);
        await gate.call('reset');
        const code = /(RST-[0-9A-Z]{4})/.exec(gate.sink.at('action').at(-1)!)![1]!;
        gate.advance(HOUR);

        expect((await gate.call(`reset ${code}`)).stderr).toMatch(/no reset code is valid/);
    });

    it('refuses to reset when the code can\'t be sent', async () => {
        const gate = testGate();
        await wrongCodes(gate, 10);
        gate.sink.fail = true;

        expect((await gate.call('reset')).stderr).toMatch(/could not be sent/);
    });

    it('never names a request RST', async () => {
        const gate = testGate();

        for (let i = 0; i < 30; i++) {
            expect((await gate.request(`echo ${i}\n`)).id).not.toBe('RST');
        }
    });
});

describe('status', () => {
    it('shows the request, without its secret or hash', async () => {
        const gate = testGate();
        const { id, approve } = await gate.request('echo status\n');

        const result = await gate.call(`status ${id.toLowerCase()}`);
        const shown = JSON.parse(result.stdout);

        expect(shown).toMatchObject({ id, state: 'pending', ticket: 'OPS-4', mode: 'user', script: 'echo status\n', wrong: 0 });
        expect(shown).not.toHaveProperty('secretHash');
        expect(shown).not.toHaveProperty('hash');
        expect(result.stdout).not.toContain(approve.split('-')[1]!);

        await gate.call(`run ${approve}`);
        expect(JSON.parse((await gate.call(`status ${id}`)).stdout)).toMatchObject({ state: 'finished', exitCode: 0 });
    });

    it('refuses an unknown or malformed ID', async () => {
        const gate = testGate();

        expect((await gate.call('status ZZZ')).stderr).toMatch(/no request ZZZ/);
        expect((await gate.call('status ZZZZ')).code).toBe(2);
        expect((await gate.call('status')).code).toBe(2);
    });

    it('marks a request expired, and prunes old ones after 30 days', async () => {
        const gate = testGate({ expiryHours: 1 });
        const { id } = await gate.request();

        gate.advance(HOUR);
        expect(JSON.parse((await gate.call(`status ${id}`)).stdout).state).toBe('expired');

        gate.advance(31 * 24 * HOUR);
        expect((await gate.call(`status ${id}`)).stderr).toMatch(/no request/);
    });
});
