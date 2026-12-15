import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { availableSkills, installSkills } from '#src/skills';

const bin = fileURLToPath(new URL('../dist/bin/console.js', import.meta.url));

function tempDir(): string {
    const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-skills-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function writeFiles(dir: string, files: Record<string, string>): void {
    for (const [path, text] of Object.entries(files)) {
        fs.mkdirSync(join(dir, path, '..'), { recursive: true });
        fs.writeFileSync(join(dir, path), text);
    }
}

const ALPHA = '---\nname: alpha\ndescription: The first skill.\n---\n\n# Alpha\n\nDo the first thing.\n';
const BETA = '---\nname: beta\ndescription: The second skill.\n---\n\n# Beta\n';
const NOTES = '# Notes\n\nmetadata: not frontmatter\n';

/** A folder of skills to ship: alpha, with a file in a subfolder, and beta. */
function source(alpha = ALPHA): string {
    const dir = tempDir();
    writeFiles(dir, { 'alpha/SKILL.md': alpha, 'alpha/reference/notes.md': NOTES, 'beta/SKILL.md': BETA });
    // not a skill: no SKILL.md
    fs.mkdirSync(join(dir, 'empty'));
    return dir;
}

/** The sha256 of a skill's files as they ship, as the installer computes it. */
function digest(files: Record<string, string>): string {
    const hash = createHash('sha256');

    for (const path of Object.keys(files).sort()) {
        hash.update(path).update('\0').update(files[path]!).update('\0');
    }

    return hash.digest('hex');
}

const read = (path: string) => fs.readFileSync(path, 'utf8');

describe('installSkills', () => {
    it('installs every skill, recording the version and sha256 at the end of the frontmatter, and copies their other files as they are', async () => {
        const target = join(tempDir(), '.claude', 'skills');
        const results = await installSkills({ source: source(), target, version: '1.2.3' });

        expect(results).toEqual([
            { name: 'alpha', action: 'installed', path: join(target, 'alpha') },
            { name: 'beta', action: 'installed', path: join(target, 'beta') },
        ]);

        const sha = digest({ 'SKILL.md': ALPHA, 'reference/notes.md': NOTES });
        expect(read(join(target, 'alpha', 'SKILL.md'))).toBe(
            `---\nname: alpha\ndescription: The first skill.\nmetadata:\n  kanban-agents-version: "1.2.3"\n  kanban-agents-sha256: "${sha}"\n---\n\n# Alpha\n\nDo the first thing.\n`,
        );
        expect(read(join(target, 'alpha', 'reference', 'notes.md'))).toBe(NOTES);
        expect(fs.existsSync(join(target, 'empty'))).toBe(false);
    });

    it('leaves a copy that is already this version alone', async () => {
        const shipped = source();
        const target = tempDir();
        await installSkills({ source: shipped, target, version: '1.2.3' });
        const file = join(target, 'alpha', 'SKILL.md');
        const before = { text: read(file), mtime: fs.statSync(file).mtimeMs };
        await new Promise((resolve) => setTimeout(resolve, 20));

        const results = await installSkills({ source: shipped, target, version: '1.2.3' });

        expect(results.map((result) => result.action)).toEqual(['current', 'current']);
        expect({ text: read(file), mtime: fs.statSync(file).mtimeMs }).toEqual(before);
    });

    it('updates an unchanged copy of an older version without asking', async () => {
        const target = tempDir();
        await installSkills({ source: source(), target, version: '1.0.0' });
        const newer = ALPHA.replace('Do the first thing.', 'Do the first thing, then check it.');
        let asked = false;

        const results = await installSkills({ source: source(newer), target, version: '1.1.0', confirm: async () => { asked = true; return false; } });

        // beta only gets the new version in its metadata
        expect(results.map((result) => result.action)).toEqual(['updated', 'updated']);
        expect(asked).toBe(false);
        expect(read(join(target, 'alpha', 'SKILL.md'))).toContain('then check it.');
        expect(read(join(target, 'alpha', 'SKILL.md'))).toContain('kanban-agents-version: "1.1.0"');
    });

    it('updates an unchanged copy when only the version changed', async () => {
        const shipped = source();
        const target = tempDir();
        await installSkills({ source: shipped, target, version: '1.0.0' });

        const results = await installSkills({ source: shipped, target, version: '1.0.1' });

        expect(results.map((result) => result.action)).toEqual(['updated', 'updated']);
        expect(read(join(target, 'beta', 'SKILL.md'))).toContain('kanban-agents-version: "1.0.1"');
    });

    const edits: [string, (dir: string) => void][] = [
        ['its SKILL.md changed', (dir) => fs.appendFileSync(join(dir, 'SKILL.md'), '\nMy own rule.\n')],
        ['a file added', (dir) => fs.writeFileSync(join(dir, 'mine.md'), 'mine\n')],
        ['a file removed', (dir) => fs.rmSync(join(dir, 'reference', 'notes.md'))],
        ['a file changed', (dir) => fs.appendFileSync(join(dir, 'reference', 'notes.md'), 'more\n')],
        ['its metadata removed', (dir) => fs.writeFileSync(join(dir, 'SKILL.md'), ALPHA)],
    ];

    it.each(edits)('keeps an edited copy, with %s, and says so', async (_, edit) => {
        const target = tempDir();
        await installSkills({ source: source(), target, version: '1.0.0' });
        edit(join(target, 'alpha'));
        const files = () => fs.readdirSync(join(target, 'alpha'), { recursive: true }).map(String).sort().map((path) => [path, fs.statSync(join(target, 'alpha', path)).isFile() ? read(join(target, 'alpha', path)) : '']);
        const before = files();

        const newer = ALPHA.replace('Do the first thing.', 'Do it differently.');
        const results = await installSkills({ source: source(newer), target, version: '2.0.0' });

        expect(results).toContainEqual({ name: 'alpha', action: 'edited', path: join(target, 'alpha') });
        expect(files()).toEqual(before);
    });

    it('replaces an edited copy with force', async () => {
        const target = tempDir();
        await installSkills({ source: source(), target, version: '1.0.0' });
        fs.appendFileSync(join(target, 'alpha', 'SKILL.md'), '\nMy own rule.\n');
        fs.writeFileSync(join(target, 'alpha', 'mine.md'), 'mine\n');

        const results = await installSkills({ source: source(), target, version: '1.0.0', force: true });

        expect(results).toContainEqual({ name: 'alpha', action: 'replaced', path: join(target, 'alpha') });
        expect(read(join(target, 'alpha', 'SKILL.md'))).not.toContain('My own rule.');
        // the whole folder is the new version: added files go too
        expect(fs.existsSync(join(target, 'alpha', 'mine.md'))).toBe(false);
        expect(read(join(target, 'alpha', 'reference', 'notes.md'))).toBe(NOTES);
    });

    it('shows the diff of an edited copy to confirm, and replaces it on yes or keeps it on no', async () => {
        for (const answer of [true, false]) {
            const target = tempDir();
            await installSkills({ source: source(), target, version: '1.0.0' });
            fs.appendFileSync(join(target, 'alpha', 'SKILL.md'), '\nMy own rule.\n');
            const asked: { name: string; diff: string }[] = [];

            const results = await installSkills({
                source: source(), target, version: '1.0.0',
                confirm: async (name, diff) => { asked.push({ name, diff }); return answer; },
            });

            // only the edited copy is asked about
            expect(asked.map((ask) => ask.name)).toEqual(['alpha']);
            expect(asked[0]!.diff).toContain('-My own rule.');
            expect(results[0]).toEqual({ name: 'alpha', action: answer ? 'replaced' : 'edited', path: join(target, 'alpha') });
            expect(read(join(target, 'alpha', 'SKILL.md')).includes('My own rule.')).toBe(! answer);
        }
    });

    it('installs only the skills named, and refuses an unknown name, listing the ones there are', async () => {
        const shipped = source();
        const target = tempDir();

        expect(await installSkills({ source: shipped, target, names: ['beta'], version: '1.0.0' })).toEqual([
            { name: 'beta', action: 'installed', path: join(target, 'beta') },
        ]);
        expect(fs.existsSync(join(target, 'alpha'))).toBe(false);

        await expect(installSkills({ source: shipped, target, names: ['beta', 'gamma'], version: '1.0.0' }))
            .rejects.toThrow('No skill gamma. There are: alpha, beta');
    });

    it('refuses a SKILL.md without frontmatter', async () => {
        const shipped = tempDir();
        writeFiles(shipped, { 'plain/SKILL.md': '# Plain\n\nNo frontmatter.\n' });

        await expect(installSkills({ source: shipped, target: tempDir(), version: '1.0.0' })).rejects.toThrow('must start with frontmatter');
    });
});

/** The built CLI, with only HOME and PATH, so no server or client.json is involved. Not a TTY: stdin is empty. */
function kanban(cwd: string, ...args: string[]) {
    const result = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', input: '', env: { HOME: cwd, PATH: process.env.PATH } });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('kanban skills', () => {
    const shipped = availableSkills();

    it('lists the skills that ship', () => {
        const listed = kanban(tempDir(), 'skills', 'list');

        expect(listed.code).toBe(0);
        expect(JSON.parse(listed.stdout)).toEqual(shipped);
        expect(shipped.length).toBeGreaterThan(0);
    });

    it('installs them into .claude/skills, then finds them current', () => {
        const project = tempDir();
        const first = kanban(project, 'skills', 'install');

        expect(first.code).toBe(0);
        expect(JSON.parse(first.stdout)).toEqual(shipped.map((name) => ({ name, action: 'installed', path: join('.claude', 'skills', name) })));

        for (const name of shipped) {
            expect(read(join(project, '.claude', 'skills', name, 'SKILL.md'))).toMatch(/\nmetadata:\n {2}kanban-agents-version: "[^"]+"\n {2}kanban-agents-sha256: "[0-9a-f]{64}"\n---\n/);
        }

        const second = kanban(project, 'skills', 'install');
        expect(JSON.parse(second.stdout).map((result: { action: string }) => result.action)).toEqual(shipped.map(() => 'current'));
    });

    it('keeps an edited copy without a terminal to ask on, and replaces it with --force', () => {
        const project = tempDir();
        const dir = join(project, 'skills');
        const [name] = shipped;
        expect(kanban(project, 'skills', 'install', name!, '--dir', dir).code).toBe(0);
        fs.appendFileSync(join(dir, name!, 'SKILL.md'), '\nMy own rule.\n');

        const kept = kanban(project, 'skills', 'install', name!, '--dir', dir);
        expect(kept.code).toBe(0);
        expect(JSON.parse(kept.stdout)).toEqual([{ name, action: 'edited', path: join(dir, name!) }]);
        expect(kept.stderr).toContain('--force');
        expect(read(join(dir, name!, 'SKILL.md'))).toContain('My own rule.');

        const forced = kanban(project, 'skills', 'install', name!, '--dir', dir, '--force');
        expect(JSON.parse(forced.stdout)).toEqual([{ name, action: 'replaced', path: join(dir, name!) }]);
        expect(read(join(dir, name!, 'SKILL.md'))).not.toContain('My own rule.');
    });

    it('fails on an unknown skill', () => {
        const result = kanban(tempDir(), 'skills', 'install', 'no-such-skill');

        expect(result.code).toBe(1);
        expect(result.stderr).toContain('No skill no-such-skill');
    });
});
