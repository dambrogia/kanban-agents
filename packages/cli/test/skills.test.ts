import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { availableSkills, installSkills, SKILLS_DIR } from '#src/skills';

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

    /** Every file of a folder, by its path in it, with its bytes. */
    const snapshot = (dir: string) => fs.readdirSync(dir, { recursive: true }).map(String).sort()
        .map((path) => [path, fs.statSync(join(dir, path)).isFile() ? fs.readFileSync(join(dir, path)).toString('base64') : '']);

    const theirs: [string, Record<string, string>][] = [
        ['the project\'s own skill, with its own frontmatter', { 'SKILL.md': '---\nname: alpha\ndescription: Ours.\n---\n\n# Ours\n', 'more.md': 'more\n' }],
        ['a skill without frontmatter', { 'SKILL.md': '# Ours\n' }],
        ['a copy whose metadata was removed', { 'SKILL.md': ALPHA, 'reference/notes.md': NOTES }],
        ['a folder without a SKILL.md', { 'readme.txt': 'hi\n' }],
    ];

    it.each(theirs)('never replaces a folder kanban didn\'t install, %s, even with force or a yes', async (_, files) => {
        const target = tempDir();
        writeFiles(join(target, 'alpha'), files);
        const before = snapshot(join(target, 'alpha'));
        let asked = false;

        const results = await installSkills({ source: source(), target, version: '1.0.0', force: true, confirm: async () => { asked = true; return true; } });

        expect(results).toEqual([
            { name: 'alpha', action: 'not-ours', path: join(target, 'alpha') },
            { name: 'beta', action: 'installed', path: join(target, 'beta') },
        ]);
        expect(asked).toBe(false);
        expect(snapshot(join(target, 'alpha'))).toEqual(before);
    });

    it('ignores dotfiles, in what ships and in the copy, and dot-folders as skills', async () => {
        const shipped = source();
        writeFiles(shipped, { 'alpha/.DS_Store': 'junk', 'alpha/reference/.hidden': 'junk', '.git/SKILL.md': ALPHA, '.draft/SKILL.md': ALPHA });
        const target = tempDir();

        expect(availableSkills(shipped)).toEqual(['alpha', 'beta']);

        await installSkills({ source: shipped, target, version: '1.0.0' });
        expect(fs.existsSync(join(target, 'alpha', '.DS_Store'))).toBe(false);
        expect(fs.existsSync(join(target, 'alpha', 'reference', '.hidden'))).toBe(false);
        // the same sha256 as without them
        expect(read(join(target, 'alpha', 'SKILL.md'))).toContain(digest({ 'SKILL.md': ALPHA, 'reference/notes.md': NOTES }));

        fs.writeFileSync(join(target, 'alpha', '.DS_Store'), 'more junk');
        const results = await installSkills({ source: shipped, target, version: '1.0.0' });
        expect(results.map((result) => result.action)).toEqual(['current', 'current']);
    });

    it('sees a copy turned to CRLF line endings as unchanged', async () => {
        const shipped = source();
        const target = tempDir();
        await installSkills({ source: shipped, target, version: '1.0.0' });

        for (const path of ['SKILL.md', join('reference', 'notes.md')]) {
            const file = join(target, 'alpha', path);
            fs.writeFileSync(file, read(file).replace(/\n/g, '\r\n'));
        }

        const results = await installSkills({ source: shipped, target, version: '1.0.0' });
        expect(results[0]!.action).toMatch(/^(current|updated)$/);

        // and a newer version updates it without asking
        const newer = await installSkills({ source: shipped, target, version: '1.0.1', confirm: async () => { throw new Error('asked'); } });
        expect(newer[0]).toEqual({ name: 'alpha', action: 'updated', path: join(target, 'alpha') });
    });

    it('installs a SKILL.md that ships with CRLF line endings', async () => {
        const target = tempDir();
        const results = await installSkills({ source: source(ALPHA.replace(/\n/g, '\r\n')), target, version: '1.0.0' });

        expect(results[0]!.action).toBe('installed');
        expect(read(join(target, 'alpha', 'SKILL.md'))).toMatch(/\nmetadata:\n {2}kanban-agents-version: "1.0.0"\n {2}kanban-agents-sha256: "[0-9a-f]{64}"\n---\n/);
        expect((await installSkills({ source: source(ALPHA.replace(/\n/g, '\r\n')), target, version: '1.0.0' }))[0]!.action).toBe('current');
    });

    it('records under a metadata key the skill already has, keeping its own entries', async () => {
        const own = '---\nname: alpha\ndescription: The first skill.\nmetadata:\n  author: someone\n  tags: [a, b]\nlicense: MIT\n---\n\n# Alpha\n';
        const shipped = source(own);
        const target = tempDir();
        await installSkills({ source: shipped, target, version: '1.0.0' });
        const file = join(target, 'alpha', 'SKILL.md');
        const installed = read(file);

        expect(installed.match(/^metadata:/gm)).toHaveLength(1);
        expect(installed).toMatch(/^---\nname: alpha\ndescription: The first skill\.\nmetadata:\n {2}kanban-agents-version: "1\.0\.0"\n {2}kanban-agents-sha256: "[0-9a-f]{64}"\n {2}author: someone\n {2}tags: \[a, b\]\nlicense: MIT\n---\n\n# Alpha\n$/);

        expect((await installSkills({ source: shipped, target, version: '1.0.0' }))[0]!.action).toBe('current');
        expect((await installSkills({ source: shipped, target, version: '1.0.1' }))[0]!.action).toBe('updated');

        fs.writeFileSync(file, read(file).replace('author: someone', 'author: someone else'));
        expect((await installSkills({ source: shipped, target, version: '1.0.1' }))[0]!.action).toBe('edited');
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

    it('leaves a folder it didn\'t install alone, even with --force, and says so', () => {
        const project = tempDir();
        const dir = join(project, 'skills');
        const [name] = shipped;
        fs.mkdirSync(join(dir, name!), { recursive: true });
        fs.writeFileSync(join(dir, name!, 'SKILL.md'), '---\nname: ours\ndescription: Ours.\n---\n');

        const result = kanban(project, 'skills', 'install', name!, '--dir', dir, '--force');

        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual([{ name, action: 'not-ours', path: join(dir, name!) }]);
        expect(result.stderr).toContain(join(dir, name!));
        expect(result.stderr).toContain('left alone');
        expect(read(join(dir, name!, 'SKILL.md'))).toBe('---\nname: ours\ndescription: Ours.\n---\n');
    });

    it('ships skills named kanban-…, each in a folder of its name', () => {
        for (const name of shipped) {
            expect(name).toMatch(/^kanban-/);
            expect(/^name: (.+)$/m.exec(read(join(SKILLS_DIR, name, 'SKILL.md')))?.[1]).toBe(name);
        }
    });

    it('fails on an unknown skill', () => {
        const result = kanban(tempDir(), 'skills', 'install', 'no-such-skill');

        expect(result.code).toBe(1);
        expect(result.stderr).toContain('No skill no-such-skill');
    });
});
