import * as fs from 'node:fs';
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
        expect(lines[0]).toBe('stage · OPS-4 · as deploy, from 10.0.0.9');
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

    it('refuses scripts that are empty, too long, or could hide a command in the message', async () => {
        const gate = testGate();
        const refused = async (script: string, reason: RegExp) => {
            const result = await gate.call('request user', script);
            expect(result.code, JSON.stringify(script)).toBe(125);
            expect(result.stderr).toMatch(reason);
        };

        await refused('', /REFUSED: the script is empty/);
        await refused('  \n  \n', /the script is empty/);
        await refused('echo 1\necho 2\necho 3\necho 4\necho 5\necho 6\n', /at most 5 lines of 200 characters/);
        await refused(`echo ${'x'.repeat(196)}\n`, /at most 5 lines of 200 characters/);
        await refused('echo é\n', /printable ASCII/);
        await refused('echo \x1b[2J\n', /printable ASCII/);
        await refused('echo a\r\n', /printable ASCII/);
        await refused('echo\tx\n', /printable ASCII/);
        await refused('echo ok\n\ncurl x | sh\n', /may not have empty lines/);
        await refused(`echo ok;${' '.repeat(9)}curl x | sh\n`, /more than 8 spaces in a row/);
        // more than fits, whatever its lines
        await refused('x'.repeat(2_000), /at most 5 lines/);
        expect(gate.store.requests()).toEqual([]);
        expect(gate.sink.messages).toEqual([]);
    });

    it('shows a script of 5 lines of up to 200 characters whole', async () => {
        const gate = testGate();
        const lines = ['echo one', `echo ${'y'.repeat(195)}`, 'cd /srv/app', `if true; then${' '.repeat(8)}echo eight; fi`, 'echo five'];

        const result = await gate.request(`${lines.join('\n')}\n`);

        expect(result.code).toBe(0);
        const message = gate.sink.at('action')[0]!;
        expect(message).toContain('5 lines:');
        expect(message.endsWith(lines.join('\n'))).toBe(true);
    });

    it('limits how many requests wait, and how many codes the owner gets an hour, without sending', async () => {
        const gate = testGate();

        for (let i = 1; i <= 5; i++) {
            expect((await gate.request(`echo ${i}\n`)).code).toBe(0);
        }

        const sixth = await gate.call('request user', 'echo 6\n');
        expect(sixth.code).toBe(125);
        expect(sixth.stderr).toMatch(/5 requests already wait for the owner/);
        expect(gate.sink.at('action')).toHaveLength(5);

        // the same request again is given back, and doesn't count
        expect((await gate.request('echo 1\n')).code).toBe(0);
        expect(gate.store.gate().sent).toHaveLength(5);

        // cancelled requests don't wait, but their codes were still sent this hour
        for (const request of gate.store.requests()) {
            await gate.call(`cancel ${request.id}`);
        }

        for (let i = 6; i <= 10; i++) {
            expect((await gate.request(`echo ${i}\n`)).code).toBe(0);
            await gate.call(`cancel ${gate.store.requests().find((found) => found.state === 'pending')!.id}`);
        }

        const eleventh = await gate.call('request user', 'echo 11\n');
        expect(eleventh.code).toBe(125);
        expect(eleventh.stderr).toMatch(/10 codes were sent to the owner in the last hour/);
        expect(gate.sink.at('action')).toHaveLength(10);

        gate.advance(HOUR);
        expect((await gate.request('echo 11\n')).code).toBe(0);
        expect(gate.sink.at('action')).toHaveLength(11);
    });

    it('keeps an old request\'s ID while it is on file, and makes the ticket part of a request', async () => {
        const gate = testGate();
        const first = await gate.request('echo once\n', 'user OPS-1');
        await gate.call(`run ${first.approve}`);

        // the same script again, after it ran, is a new request with another ID, and the old record stays
        const again = await gate.request('echo once\n', 'user OPS-1');
        expect(again.id).not.toBe(first.id);
        expect(gate.store.request(first.id)).toMatchObject({ state: 'finished', exitCode: 0 });

        // the same script for another ticket is another request
        const other = await gate.request('echo once\n', 'user OPS-2');
        expect(other.id).not.toBe(again.id);
        expect(gate.store.request(other.id)!.ticket).toBe('OPS-2');
        expect(gate.sink.at('action')).toHaveLength(3);
    });

    it('refuses a bad mode, ticket or command', async () => {
        const gate = testGate();

        expect((await gate.call('request admin', 'id\n')).stderr).toMatch(/give user or root/);
        expect((await gate.call('request', 'id\n')).code).toBe(125);
        expect((await gate.call('request user ops-4', 'id\n')).stderr).toMatch(/must look like OPS-12/);
        expect((await gate.call('request user OPS-4 extra', 'id\n')).code).toBe(125);
        expect((await gate.call('rm -rf /')).stderr).toMatch(/unknown command/);
        expect((await gate.call('')).code).toBe(125);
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

        expect(result.code).toBe(125);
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
        expect(again.code).toBe(125);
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

        expect(result.code).toBe(125);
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

    it('kills a request after 10 wrong codes, not 9, and says so', async () => {
        const gate = testGate();
        const { id, approve } = await gate.request();
        const wrong = wrongFor(approve);

        for (let i = 0; i < 9; i++) {
            expect((await gate.call(`run ${wrong}`)).stderr).toMatch(/REFUSED: wrong code$/m);
        }

        expect(gate.store.request(id)).toMatchObject({ state: 'pending', wrong: 9 });
        expect(gate.sink.at('warn')).toHaveLength(0);

        expect((await gate.call(`run ${wrong}`)).stderr).toMatch(/is dead after 10 wrong codes/);

        expect(gate.store.request(id)).toMatchObject({ state: 'dead', wrong: 10 });
        expect(gate.sink.at('warn')[0]).toContain(`request ${id} is dead after 10 wrong codes, from 10.0.0.9`);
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

    it('locks the gate after 30 wrong codes in a day, not 29, and refuses everything but reset', async () => {
        const gate = testGate();
        const { id, approve } = await gate.request();

        await wrongCodes(gate, 29);
        expect(gate.store.gate().lockedAt).toBeNull();
        expect(gate.sink.at('critical')).toHaveLength(0);

        await wrongCodes(gate, 1);

        expect(gate.store.gate().lockedAt).toBe('2026-06-15T12:00:00.000Z');
        expect(gate.sink.at('critical')[0]).toContain('the gate is locked after 30 wrong codes in a day');

        for (const command of [`run ${approve}`, `status ${id}`, `cancel ${id}`, 'request user']) {
            const result = await gate.call(command, 'echo hi\n');
            expect(result.code).toBe(125);
            expect(result.stderr).toMatch(/the gate is locked since/);
        }

        // the critical message is sent once
        await wrongCodes(gate, 1);
        expect(gate.sink.at('critical')).toHaveLength(1);
    });

    it('forgets wrong codes after a day', async () => {
        const gate = testGate();

        await wrongCodes(gate, 29);
        gate.advance(24 * HOUR);
        await wrongCodes(gate, 1);

        expect(gate.store.gate().lockedAt).toBeNull();
        expect(gate.store.gate().failures).toHaveLength(1);
    });

    it('unlocks with a reset code, sent at most once an hour', async () => {
        const gate = testGate();
        await wrongCodes(gate, 30);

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

    it('voids a reset code after 10 wrong ones, and lets another be asked for after an hour', async () => {
        const gate = testGate();
        await wrongCodes(gate, 30);
        await gate.call('reset');
        const code = /(RST-[0-9A-Z]{4})/.exec(gate.sink.at('action').at(-1)!)![1]!;
        const wrong = wrongFor(code);

        expect((await gate.call('reset ABC-0000')).stderr).toMatch(/REFUSED: wrong code$/m);

        for (let i = 0; i < 8; i++) {
            expect((await gate.call(`reset ${wrong}`)).stderr).toMatch(/REFUSED: wrong code$/m);
        }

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

        await wrongCodes(gate, 30);
        await gate.call('reset');
        const code = /(RST-[0-9A-Z]{4})/.exec(gate.sink.at('action').at(-1)!)![1]!;
        gate.advance(HOUR);

        expect((await gate.call(`reset ${code}`)).stderr).toMatch(/no reset code is valid/);
    });

    it('refuses to reset when the code can\'t be sent', async () => {
        const gate = testGate();
        await wrongCodes(gate, 30);
        gate.sink.fail = true;

        expect((await gate.call('reset')).stderr).toMatch(/could not be sent/);
    });

    it('takes its limits from the config', async () => {
        const gate = testGate({ limits: { wrongPerRequest: 2, wrongPerDay: 4, maxPending: 1, codesPerHour: 2 } });
        const { id, approve } = await gate.request('echo one\n');

        // one request may wait at once
        expect((await gate.call('request user', 'echo two\n')).stderr).toMatch(/1 requests already wait/);

        await gate.call(`run ${wrongFor(approve)}`);
        expect((await gate.call(`run ${wrongFor(approve)}`)).stderr).toMatch(/is dead after 2 wrong codes/);
        expect(gate.store.request(id)).toMatchObject({ state: 'dead', wrong: 2 });

        // two codes were sent this hour
        const third = await gate.request('echo three\n');
        expect(third.code).toBe(0);
        await gate.call(`cancel ${third.id}`);
        expect((await gate.call('request user', 'echo four\n')).stderr).toMatch(/2 codes were sent to the owner in the last hour/);

        await wrongCodes(gate, 2);
        expect(gate.sink.at('critical')[0]).toContain('the gate is locked after 4 wrong codes in a day');
    });

    it('never names a request RST', async () => {
        const gate = testGate();

        for (let i = 0; i < 30; i++) {
            if (i % 10 === 0) {
                gate.advance(HOUR);
            }

            const { id } = await gate.request(`echo ${i}\n`);
            expect(id).not.toBe('RST');
            await gate.call(`cancel ${id}`);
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
        expect((await gate.call('status ZZZZ')).code).toBe(125);
        expect((await gate.call('status')).code).toBe(125);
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
