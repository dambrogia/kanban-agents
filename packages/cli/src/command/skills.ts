import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Command } from '@commander-js/extra-typings';
import { printJson } from '#src/command/output';
import { availableSkills, installSkills } from '#src/skills';

const version: string = createRequire(import.meta.url)('../../package.json').version;

/** The skills agents and the owner use with kanban, installed into a project. No server needed. */
export function skills() {
    const command = new Command('skills').description('The skills for agents and the owner, installed into a project\'s .claude/skills');

    command.command('list')
        .description('The skills that ship with this CLI')
        .action(() => printJson(availableSkills()));

    command.command('install')
        .description('Copy the skills into the project. Unchanged copies of older versions are updated; edited copies are kept, '
            + 'unless --force, or you say yes after seeing the diff. A folder kanban did not install is never replaced')
        .argument('[names...]', 'only these skills (default: all)')
        .option('--dir <path>', 'the skills folder', join('.claude', 'skills'))
        .option('--force', 'replace edited copies without asking')
        .action(async (names, { dir, force }) => {
            const interactive = process.stdin.isTTY && process.stderr.isTTY;
            const results = await installSkills({
                target: dir,
                names: names.length === 0 ? undefined : names,
                force: force === true,
                version,
                confirm: interactive ? confirm : undefined,
            });

            printJson(results);

            if (results.some((result) => result.action === 'edited')) {
                console.error('Edited copies were kept. Run with --force to replace them, or merge the changes by hand.');
            }

            for (const result of results.filter((found) => found.action === 'not-ours')) {
                console.error(`${result.path} wasn't installed by kanban, so it was left alone. Rename or move it to install ${result.name}.`);
            }
        });

    return command;
}

/** Shows the diff from an edited copy to the new version, and asks. */
async function confirm(name: string, diff: string): Promise<boolean> {
    process.stderr.write(`${diff}\n`);
    const readline = createInterface({ input: process.stdin, output: process.stderr });

    try {
        return /^y(es)?$/i.test((await readline.question(`${name} was edited. Replace it with the new version? [y/N] `)).trim());
    } finally {
        readline.close();
    }
}
