import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { git, testGate, testRepo } from './support.js';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** A gate whose repository is a local bare one, with deploy.sh on main that reads a file next to it. */
function setup() {
    const repo = testRepo();
    const first = repo.commit({ 'scripts/deploy.sh': 'cat scripts/version.txt\nexit 0\n', 'scripts/version.txt': 'v1\n' });
    const gate = testGate({ repo: { url: repo.bare, web: 'https://github.com/owner/product' } });

    /** Requests deploy.sh at a commit, and returns the ID and code. */
    const request = async (commit: string, path = 'scripts/deploy.sh') => {
        const result = await gate.call(`request-repo user ${commit} ${path} OPS-7`);
        const message = gate.sink.at('action').at(-1) ?? '';
        return { ...result, id: result.stdout.trim(), message, approve: /Approve: (\S+)/.exec(message)?.[1] ?? '' };
    };

    return { repo, first, gate, request };
}

describe('scripts in the repository', () => {
    it('describes a script on main with a link to it, and runs it from the repository at that commit', async () => {
        const { first, gate, request } = await setup();
        const requested = await request(first);

        expect(requested.code).toBe(0);
        const script = 'cat scripts/version.txt\nexit 0\n';
        expect(requested.message).toContain(`scripts/deploy.sh at ${first.slice(0, 12)} on main, 2 lines, sha256 ${sha256(script).slice(0, 12)}`);
        expect(requested.message).toContain(`The script: https://github.com/owner/product/blob/${first}/scripts/deploy.sh`);
        expect(requested.message).toContain('First run here');
        // linked, not shown: its web page shows it whole
        expect(requested.message).not.toContain('cat scripts/version.txt');
        expect(gate.store.request(requested.id)!.sha256).toBe(sha256(script));

        const run = await gate.call(`run ${requested.approve}`);

        // the file next to the script is there
        expect(run).toMatchObject({ code: 0, stdout: 'v1\n' });
        expect(gate.store.gate().lastRuns).toEqual({ 'scripts/deploy.sh': first });
        // as the run-as user, from the unpacked repository, by a relative path
        expect(gate.sudo.calls()).toEqual(['-n -u deploy -- bash ./scripts/deploy.sh']);
    });

    it('says when a script is the same as its last run, or links to what changed since', async () => {
        const { repo, first, gate, request } = await setup();
        await gate.call(`run ${(await request(first)).approve}`);

        expect((await request(first)).message).toContain('Same commit as its last run here');

        const second = repo.commit({ 'scripts/version.txt': 'v2\n' });
        const changed = await request(second);

        expect(changed.message).toContain(`Changes since its last run here: https://github.com/owner/product/compare/${first}...${second}`);
        expect((await gate.call(`run ${changed.approve}`)).stdout).toBe('v2\n');
    });

    it('fetches commits made after the mirror was made', async () => {
        const { repo, first, gate, request } = await setup();
        await request(first);

        const later = repo.commit({ 'scripts/version.txt': 'v3\n' });
        const requested = await request(later);

        expect(requested.code).toBe(0);
        expect((await gate.call(`run ${requested.approve}`)).stdout).toBe('v3\n');
    });

    it('refuses a commit that isn\'t on main', async () => {
        const { repo, gate, request } = await setup();
        const side = repo.commit({ 'scripts/deploy.sh': 'echo unreviewed\n' }, 'side');

        const result = await request(side);

        expect(result.code).toBe(125);
        expect(result.stderr).toMatch(/is not on main: only merged scripts run/);
        expect(gate.store.requests()).toEqual([]);
        expect(gate.sink.messages).toEqual([]);
    });

    it('refuses a path that isn\'t there, or is empty, and takes any text, as the owner reads it on its web page', async () => {
        const { repo, first, request } = await setup();

        expect((await request(first, 'scripts/missing.sh')).stderr).toMatch(/there is no scripts\/missing.sh at/);

        const commit = repo.commit({ 'scripts/empty.sh': '  \n', 'scripts/accents.sh': 'echo é\n' });
        expect((await request(commit, 'scripts/empty.sh')).stderr).toMatch(/is empty/);
        expect((await request(commit, 'scripts/accents.sh')).code).toBe(0);
    });

    it('refuses a bad path or a short commit before fetching anything', async () => {
        const { first, gate } = await setup();

        for (const path of ['../etc/passwd', '/etc/passwd', 'scripts/../../x', 'scripts/a b.sh', 'scripts/$(id).sh']) {
            const result = await gate.call(`request-repo user ${first} ${path}`);
            expect(result.code).toBe(125);
        }

        expect((await gate.call(`request-repo user ${first.slice(0, 12)} scripts/deploy.sh`)).stderr).toMatch(/must be a full hash/);
        expect((await gate.call('request-repo user')).code).toBe(125);
        expect((await gate.call(`request-repo user ${first} scripts/deploy.sh OPS-7 extra`)).code).toBe(125);
    });

    it('refuses repository scripts when the host has no repo', async () => {
        const { first } = await setup();
        const bare = testGate();

        expect((await bare.call(`request-repo user ${first} scripts/deploy.sh`)).stderr).toMatch(/has no repo, so repository scripts are off/);
    });

    it('links a long script without showing any of it, so the message stays short', async () => {
        const { repo, request } = await setup();
        const long = repo.commit({ 'scripts/long.sh': Array.from({ length: 450 }, (_, i) => `echo ${'x'.repeat(150)} ${i + 1}`).join('\n') + '\n' });

        const { code, message } = await request(long, 'scripts/long.sh');

        expect(code).toBe(0);
        expect(message).toContain('scripts/long.sh at');
        expect(message).toContain('450 lines');
        expect(message).not.toContain('echo');
        expect(message.length).toBeLessThan(1_000);
    });

    it('runs exactly the bytes it was requested for, ignoring the repository\'s export attributes', async () => {
        const { repo, gate, request } = await setup();
        // export-subst would turn this into the refs of the mirror, such as a branch named to run a command
        const script = "echo '$Format:%D$'\n";
        const commit = repo.commit({ 'scripts/subst.sh': script, 'scripts/hidden.sh': 'echo hidden\n', '.gitattributes': 'scripts/subst.sh export-subst\nscripts/hidden.sh export-ignore\n' });

        const subst = await request(commit, 'scripts/subst.sh');
        expect((await gate.call(`run ${subst.approve}`))).toMatchObject({ code: 0, stdout: '$Format:%D$\n' });

        // an export-ignore'd script is unpacked all the same
        const hidden = await request(commit, 'scripts/hidden.sh');
        expect((await gate.call(`run ${hidden.approve}`))).toMatchObject({ code: 0, stdout: 'hidden\n' });
        expect(gate.store.request(subst.id)!.sha256).toBe(sha256(script));
    });

    it('runs nothing when the unpacked script isn\'t the one requested', async () => {
        const { first, gate, request } = await setup();
        const requested = await request(first);
        // as if the bytes changed between the request and the run
        const stored = gate.store.request(requested.id)!;
        gate.store.save({ ...stored, sha256: sha256('something else') });

        const run = await gate.call(`run ${requested.approve}`);

        expect(run.code).toBe(125);
        expect(run.stdout).toBe('');
        expect(run.stderr).toMatch(/REFUSED: scripts\/deploy.sh isn't the script that was approved, so it didn't run/);
        expect(gate.sudo.calls()).toEqual([]);
        expect(gate.store.request(requested.id)).toMatchObject({ state: 'finished', exitCode: null, error: expect.stringMatching(/isn't the script that was approved/) });
        expect(gate.sink.at('error').at(-1)).toContain(`${requested.id} didn't run`);
    });

    it('refuses a link, which would run another file than the one shown', async () => {
        const { repo, gate, request } = await setup();
        fs.mkdirSync(join(repo.work, 'scripts'), { recursive: true });
        fs.symlinkSync('/etc/hostname', join(repo.work, 'scripts', 'link.sh'));
        const commit = repo.commit({ 'scripts/plain.sh': 'echo plain\n' });
        expect(git(repo.work, 'ls-tree', commit, '--', 'scripts/link.sh')).toMatch(/^120000 /);

        const result = await request(commit, 'scripts/link.sh');

        expect(result.code).toBe(125);
        expect(result.stderr).toMatch(/isn't a plain file, such as a link/);
        expect(gate.sink.messages).toEqual([]);
    });

    it('refuses a path with a part that starts with a dash', async () => {
        const { repo, gate } = await setup();
        const commit = repo.commit({ '-x.sh': 'echo dash\n', 'scripts/--login': 'echo login\n' });

        for (const path of ['-x.sh', 'scripts/--login']) {
            const result = await gate.call(`request-repo user ${commit} ${path}`);
            expect(result.code).toBe(125);
            expect(result.stderr).toMatch(/a part starting with -/);
        }
    });

    it('fetches main again for every request, so a commit pushed off main is refused', async () => {
        const { repo, first, gate, request } = await setup();
        const second = repo.commit({ 'scripts/version.txt': 'v2\n' });
        // the mirror gets second while it is on main
        expect((await request(second)).code).toBe(0);

        git(repo.work, 'reset', '-q', '--hard', first);
        git(repo.work, 'push', '-q', '--force', 'origin', 'main');
        await gate.call(`cancel ${gate.store.requests()[0]!.id}`);

        const result = await gate.call(`request-repo user ${second} scripts/deploy.sh OPS-8`);
        expect(result.code).toBe(125);
        expect(result.stderr).toMatch(/is not on main/);
    });
});
