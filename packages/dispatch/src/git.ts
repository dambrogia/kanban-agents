import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { dirname } from 'node:path';

export type MergeResult =
    | { merged: true }
    | { merged: false; empty: true }
    | { merged: false; conflicts: string[] }
    /** Git refused without a conflict, e.g. over uncommitted changes in the main checkout. */
    | { merged: false; error: string };

export const branchOf = (ticket: string) => `kanban/${ticket}`;

/** Tries to push before giving up, when another dispatcher keeps pushing first. */
const PUSH_ATTEMPTS = 3;

/** A fresh worktree on the ticket's branch, starting from the base branch, or from the remote's when there is one. */
export function addWorktree(repo: string, path: string, branch: string, base: string, remote?: string): void {
    git(repo, ['worktree', 'add', '-q', '-B', branch, path, remote === undefined ? base : `${remote}/${base}`]);
}

/** Adds a pattern to the repository's info/exclude, once, so files like it are never committed from any worktree. */
export function excludeFromGit(worktree: string, pattern: string): void {
    const file = git(worktree, ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude']).stdout.trim();
    const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : [];

    if (! lines.includes(pattern)) {
        fs.mkdirSync(dirname(file), { recursive: true });
        fs.appendFileSync(file, `${lines.length > 0 && lines.at(-1) !== '' ? '\n' : ''}${pattern}\n`);
    }
}

/** Whether git tracks anything at this path in the worktree. */
export function isTracked(worktree: string, path: string): boolean {
    return git(worktree, ['ls-files', '--', path]).stdout.trim() !== '';
}

/** Brings the remote's base branch up to date locally. */
export function fetch(repo: string, remote: string, base: string): void {
    git(repo, ['fetch', '-q', remote, base]);
}

/** Fast-forwards the main checkout to the remote's base branch. Undefined if it worked, otherwise why not. */
export function pull(repo: string, remote: string, base: string): string | undefined {
    if (current(repo) !== base) {
        return `the main checkout ${repo} is on ${current(repo)}, not ${base}`;
    }

    return run(repo, ['fetch', '-q', remote, base]) ?? run(repo, ['merge', '--ff-only', '-q', `${remote}/${base}`]);
}

export function removeWorktree(repo: string, path: string): void {
    if (fs.existsSync(path)) {
        git(repo, ['worktree', 'remove', '--force', path]);
    }

    git(repo, ['worktree', 'prune']);
}

/** Commits whatever the run left uncommitted. Returns false if there was nothing. */
export function commitAll(dir: string, message: string): boolean {
    git(dir, ['add', '-A']);

    if (git(dir, ['diff', '--cached', '--quiet'], true).status === 0) {
        return false;
    }

    git(dir, ['commit', '-q', '-m', message]);
    return true;
}

/**
 * Merges the branch into the base branch, in the main checkout. A conflict is aborted, never left half done.
 * With a remote, the base branch is brought up to date first and pushed after. If someone else pushed in
 * between, the merge is undone and done again on top of theirs.
 */
export function merge(repo: string, branch: string, base: string, message: string, remote?: string): MergeResult {
    if (current(repo) !== base) {
        throw new Error(`The main checkout ${repo} is on ${current(repo)}, not ${base}`);
    }

    let pushError = '';

    for (let attempt = 1; attempt <= (remote === undefined ? 1 : PUSH_ATTEMPTS); attempt++) {
        if (remote !== undefined) {
            const updated = run(repo, ['fetch', '-q', remote, base]) ?? run(repo, ['merge', '--ff-only', '-q', `${remote}/${base}`]);

            if (updated !== undefined) {
                return { merged: false, error: `${base} could not be updated from ${remote}: ${updated}` };
            }
        }

        if (git(repo, ['merge-base', '--is-ancestor', branch, base], true).status === 0) {
            return { merged: false, empty: true };
        }

        const before = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
        const result = git(repo, ['merge', '--no-ff', '-q', '-m', message, branch], true);

        if (result.status !== 0) {
            const conflicts = git(repo, ['diff', '--name-only', '--diff-filter=U']).stdout.split('\n').filter(Boolean);
            git(repo, ['merge', '--abort'], true);

            return conflicts.length > 0
                ? { merged: false, conflicts }
                : { merged: false, error: (result.stderr || result.stdout).trim() };
        }

        if (remote === undefined) {
            return { merged: true };
        }

        const pushed = run(repo, ['push', '-q', remote, base]);

        if (pushed === undefined) {
            return { merged: true };
        }

        // keeps the base branch equal to the remote's, so the next try starts from theirs
        git(repo, ['reset', '-q', '--keep', before]);
        pushError = pushed;
    }

    return { merged: false, error: `could not push ${base} to ${remote} after ${PUSH_ATTEMPTS} tries: ${pushError}` };
}

export function deleteBranch(repo: string, branch: string): void {
    git(repo, ['branch', '-q', '-D', branch], true);
}

/** Undefined if it worked, otherwise what git said. */
function run(dir: string, args: string[]): string | undefined {
    const result = git(dir, args, true);
    return result.status === 0 ? undefined : (result.stderr || result.stdout).trim() || `git ${args[0]} failed`;
}

function current(repo: string): string {
    return git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
}

function git(dir: string, args: string[], allowFailure = false) {
    const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });

    if (! allowFailure && result.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed in ${dir}: ${(result.stderr || result.stdout).trim()}`);
    }

    return result;
}
