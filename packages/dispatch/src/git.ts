import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';

export type MergeResult =
    | { merged: true }
    | { merged: false; empty: true }
    | { merged: false; conflicts: string[] }
    /** Git refused without a conflict, e.g. over uncommitted changes in the main checkout. */
    | { merged: false; error: string };

export const branchOf = (ticket: string) => `kanban/${ticket}`;

/** A fresh worktree on the ticket's branch, starting from the base branch. */
export function addWorktree(repo: string, path: string, branch: string, base: string): void {
    git(repo, ['worktree', 'add', '-q', '-B', branch, path, base]);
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

/** Merges the branch into the base branch, in the main checkout. A conflict is aborted, never left half done. */
export function merge(repo: string, branch: string, base: string, message: string): MergeResult {
    if (current(repo) !== base) {
        throw new Error(`The main checkout ${repo} is on ${current(repo)}, not ${base}`);
    }

    if (git(repo, ['merge-base', '--is-ancestor', branch, base], true).status === 0) {
        return { merged: false, empty: true };
    }

    const result = git(repo, ['merge', '--no-ff', '-q', '-m', message, branch], true);

    if (result.status === 0) {
        return { merged: true };
    }

    const conflicts = git(repo, ['diff', '--name-only', '--diff-filter=U']).stdout.split('\n').filter(Boolean);
    git(repo, ['merge', '--abort'], true);

    return conflicts.length > 0
        ? { merged: false, conflicts }
        : { merged: false, error: (result.stderr || result.stdout).trim() };
}

export function deleteBranch(repo: string, branch: string): void {
    git(repo, ['branch', '-q', '-D', branch], true);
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
