import { describe, expect, it } from 'vitest';
import { testGate, testRepo } from './support.js';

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
        expect(requested.message).toContain(`scripts/deploy.sh at ${first.slice(0, 12)} on main, 2 lines`);
        expect(requested.message).toContain(`https://github.com/owner/product/blob/${first}/scripts/deploy.sh`);
        expect(requested.message).toContain('First run here');
        expect(requested.message).toContain('cat scripts/version.txt');

        const run = await gate.call(`run ${requested.approve}`);

        // the file next to the script is there
        expect(run).toMatchObject({ code: 0, stdout: 'v1\n' });
        expect(gate.store.gate().lastRuns).toEqual({ 'scripts/deploy.sh': first });
    });

    it('says when a script is the same as its last run, or links to what changed since', async () => {
        const { repo, first, gate, request } = await setup();
        await gate.call(`run ${(await request(first)).approve}`);

        expect((await request(first)).message).toContain('Same as its last run here');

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

        expect(result.code).toBe(2);
        expect(result.stderr).toMatch(/is not on main: only merged scripts run/);
        expect(gate.store.requests()).toEqual([]);
        expect(gate.sink.messages).toEqual([]);
    });

    it('refuses a path that isn\'t there, or isn\'t plain text', async () => {
        const { repo, first, request } = await setup();

        expect((await request(first, 'scripts/missing.sh')).stderr).toMatch(/there is no scripts\/missing.sh at/);

        const binary = repo.commit({ 'scripts/binary.sh': 'echo é\n' });
        expect((await request(binary, 'scripts/binary.sh')).stderr).toMatch(/printable ASCII/);
    });

    it('refuses a bad path or a short commit before fetching anything', async () => {
        const { first, gate } = await setup();

        for (const path of ['../etc/passwd', '/etc/passwd', 'scripts/../../x', 'scripts/a b.sh', 'scripts/$(id).sh']) {
            const result = await gate.call(`request-repo user ${first} ${path}`);
            expect(result.code).toBe(2);
        }

        expect((await gate.call(`request-repo user ${first.slice(0, 12)} scripts/deploy.sh`)).stderr).toMatch(/must be a full hash/);
        expect((await gate.call('request-repo user')).code).toBe(2);
        expect((await gate.call(`request-repo user ${first} scripts/deploy.sh OPS-7 extra`)).code).toBe(2);
    });

    it('refuses repository scripts when the host has no repo', async () => {
        const { first } = await setup();
        const bare = testGate();

        expect((await bare.call(`request-repo user ${first} scripts/deploy.sh`)).stderr).toMatch(/has no repo, so repository scripts are off/);
    });

    it('shows the first 40 lines of a long script', async () => {
        const { repo, request } = await setup();
        const long = repo.commit({ 'scripts/long.sh': Array.from({ length: 45 }, (_, i) => `echo ${i + 1}`).join('\n') + '\n' });

        const { message } = await request(long, 'scripts/long.sh');

        expect(message).toContain('echo 40\n');
        expect(message).not.toContain('echo 41');
        expect(message).toContain('… 5 more lines');
    });
});
