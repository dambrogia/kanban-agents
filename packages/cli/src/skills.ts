import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The skills that ship with the CLI. */
export const SKILLS_DIR = fileURLToPath(new URL('../skills', import.meta.url));

/**
 * What a copy is, against the skill that ships:
 * - installed: it wasn't there, and now is
 * - updated: it was an unchanged copy of an older version, and now is this one
 * - current: it already is this version, unchanged
 * - edited: someone changed it, so it was left alone
 * - replaced: it was edited, and replaced anyway
 * - not-ours: a folder of that name that kanban didn't install, such as the project's own skill. Never replaced
 */
export type SkillAction = 'installed' | 'updated' | 'current' | 'edited' | 'replaced' | 'not-ours';

export type SkillResult = { name: string; action: SkillAction; path: string };

export type InstallOptions = {
    /** Where the skills ship from. */
    source?: string;
    /** The project's skills folder, such as .claude/skills. */
    target: string;
    /** Only these skills. All of them when left out. */
    names?: string[] | undefined;
    /** Replace edited copies without asking. Never a folder kanban didn't install. */
    force?: boolean;
    /** Asked for each edited copy, with the diff from it to the new version. Left out: edited copies are kept. */
    confirm?: ((name: string, diff: string) => Promise<boolean>) | undefined;
    /** The CLI's version, recorded in each copy. */
    version: string;
};

const MARKDOWN = 'SKILL.md';

/** The skills that ship, by name: each folder with a SKILL.md. */
export function availableSkills(source = SKILLS_DIR): string[] {
    return fs.readdirSync(source, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && ! entry.name.startsWith('.') && fs.existsSync(join(source, entry.name, MARKDOWN)))
        .map((entry) => entry.name)
        .sort();
}

/**
 * Copies each skill into the project's skills folder, as <target>/<name>/, recording in the frontmatter of its
 * SKILL.md the version and the sha256 it was installed with. That tells an unchanged copy, which is updated without
 * asking, from one someone edited, which is only replaced with force or after confirm says yes.
 */
export async function installSkills(options: InstallOptions): Promise<SkillResult[]> {
    const source = options.source ?? SKILLS_DIR;
    const available = availableSkills(source);
    const names = options.names ?? available;
    const unknown = names.filter((name) => ! available.includes(name));

    if (unknown.length > 0) {
        throw new Error(`No skill ${unknown.join(', ')}. There are: ${available.join(', ')}`);
    }

    const results: SkillResult[] = [];

    for (const name of names) {
        const from = join(source, name);
        const to = join(options.target, name);
        const shipped = digest(readSkill(from));
        const rendered = render(readSkill(from), options.version, shipped);

        if (! fs.existsSync(to)) {
            write(to, rendered);
            results.push({ name, action: 'installed', path: to });
            continue;
        }

        const installed = readSkill(to);
        const recorded = recordedDigest(installed);

        if (recorded === undefined) {
            results.push({ name, action: 'not-ours', path: to });
            continue;
        }

        const unchanged = digest(stripped(installed)) === recorded;

        if (unchanged && recorded === shipped && sameFiles(installed, rendered)) {
            results.push({ name, action: 'current', path: to });
        } else if (unchanged) {
            write(to, rendered);
            results.push({ name, action: 'updated', path: to });
        } else if (options.force || (options.confirm !== undefined && await options.confirm(name, diff(to, rendered)))) {
            write(to, rendered);
            results.push({ name, action: 'replaced', path: to });
        } else {
            results.push({ name, action: 'edited', path: to });
        }
    }

    return results;
}

type Files = Map<string, string>;

/** Every file of a skill folder, by its path in it, without dotfiles such as .DS_Store, and with \n line endings. */
function readSkill(dir: string): Files {
    const files: Files = new Map();
    const visit = (folder: string) => {
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
            const path = join(folder, entry.name);

            if (entry.name.startsWith('.')) {
                continue;
            } else if (entry.isDirectory()) {
                visit(path);
            } else if (entry.isFile()) {
                files.set(relative(dir, path).split('\\').join('/'), fs.readFileSync(path, 'utf8').replace(/\r\n/g, '\n'));
            }
        }
    };

    visit(dir);
    return files;
}

/** The sha256 of a skill's files and their paths. */
function digest(files: Files): string {
    const hash = createHash('sha256');

    for (const path of [...files.keys()].sort()) {
        hash.update(path).update('\0').update(files.get(path)!).update('\0');
    }

    return hash.digest('hex');
}

/** What the copy records about itself, as the first lines of its frontmatter's metadata. */
const RECORDED = / {2}kanban-agents-version: "([^"\n]*)"\n {2}kanban-agents-sha256: "([0-9a-f]{64})"\n/;
const METADATA = new RegExp(`^(metadata:\\n)${RECORDED.source}`, 'm');

function recordedDigest(files: Files): string | undefined {
    return METADATA.exec(files.get(MARKDOWN) ?? '')?.[3];
}

/** The skill without what the copy records about itself, as it shipped. */
function stripped(files: Files): Files {
    const markdown = files.get(MARKDOWN);

    if (markdown === undefined) {
        return files;
    }

    // a metadata key that held only what was recorded goes too
    const without = markdown.replace(METADATA, '$1').replace(/^metadata:\n(?![ \t])/m, '');
    return new Map([...files, [MARKDOWN, without]]);
}

/**
 * The skill as it is installed: its SKILL.md with the version and sha256 first in its frontmatter's metadata, which
 * is added at the end of the frontmatter when it has none.
 */
function render(files: Files, version: string, sha256: string): Files {
    const markdown = files.get(MARKDOWN)!;
    const end = markdown.startsWith('---\n') ? markdown.indexOf('\n---\n', 3) : -1;

    if (end === -1) {
        throw new Error('A skill\'s SKILL.md must start with frontmatter between --- lines');
    }

    const recorded = `  kanban-agents-version: "${version}"\n  kanban-agents-sha256: "${sha256}"\n`;
    const frontmatter = markdown.slice(0, end + 1);
    const key = /^metadata:\n/m.exec(frontmatter);
    const rendered = key === null
        ? `${frontmatter}metadata:\n${recorded}`
        : `${frontmatter.slice(0, key.index + key[0].length)}${recorded}${frontmatter.slice(key.index + key[0].length)}`;

    return new Map([...files, [MARKDOWN, `${rendered}${markdown.slice(end + 1)}`]]);
}

function sameFiles(a: Files, b: Files): boolean {
    return a.size === b.size && [...a].every(([path, text]) => b.get(path) === text);
}

/** Replaces the folder with these files. */
function write(dir: string, files: Files): void {
    fs.rmSync(dir, { recursive: true, force: true });

    for (const [path, text] of files) {
        fs.mkdirSync(join(dir, path, '..'), { recursive: true });
        fs.writeFileSync(join(dir, path), text);
    }
}

/** A unified diff from the installed copy to the new version, by diff -ru, or a note when diff isn't there. */
function diff(installed: string, rendered: Files): string {
    const temporary = fs.mkdtempSync(join(tmpdir(), 'kanban-skill-'));

    try {
        const name = installed.split(/[\\/]/).pop()!;
        write(join(temporary, name), rendered);
        const result = spawnSync('diff', ['-ru', installed, join(temporary, name)], { encoding: 'utf8' });
        return result.error === undefined ? result.stdout : `(diff isn't available: compare ${installed} by hand)`;
    } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
    }
}
