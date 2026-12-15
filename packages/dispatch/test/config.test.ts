import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { loadConfig } from '#src/config';

/** A checkout, and a folder of the dispatcher's own next to it. */
function layout() {
    const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-dispatch-config-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const repo = join(dir, 'repo');
    const own = join(dir, 'dispatch');
    fs.mkdirSync(join(repo, 'bin'), { recursive: true });
    fs.mkdirSync(own);
    fs.writeFileSync(join(repo, 'bin', 'check-run'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(join(own, 'check-run'), '#!/bin/sh\n', { mode: 0o755 });

    const write = (folder: string, settings: Record<string, unknown> = {}) => {
        const file = join(folder, 'kanban-dispatch.json');
        fs.writeFileSync(file, JSON.stringify({
            repo,
            groups: [{ boards: ['DEV'], maxTaken: 1 }],
            promptsDir: join(repo, 'workflows'),
            conflicts: { board: 'DEV', status: 'ready' },
            ...settings,
        }));
        return file;
    };

    return { dir, repo, own, write };
}

describe('where the config and hooks live', () => {
    it('takes a config of its own, with prompts in the repo and hooks that are commands or scripts outside it', () => {
        const { repo, own, write } = layout();
        const config = loadConfig(write(own, {
            repo: '../repo',
            hooks: { setup: 'pnpm install --frozen-lockfile', after: `${own}/check-run --strict`, notify: 'echo "$KANBAN_NOTIFY_MESSAGE"' },
        }));

        expect(config.repo).toBe(repo);
        expect(config.promptsDir).toBe(join(repo, 'workflows'));
        expect(config.stateDir).toBe(join(own, '.kanban-dispatch'));
    });

    it('needs repo', () => {
        const { own, write } = layout();
        const file = write(own);
        const { repo: _repo, ...rest } = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.writeFileSync(file, JSON.stringify(rest));

        expect(() => loadConfig(file)).toThrow(/repo/);
    });

    it('refuses a config inside the repo, or reached through a link into it, saying where to move it', () => {
        const { repo, own, write } = layout();
        expect(() => loadConfig(write(repo))).toThrow(/is inside the repo .*~\/\.config\/kanban-dispatch\/<project>\//s);

        const linked = join(own, 'linked.json');
        fs.symlinkSync(write(join(repo, 'bin')), linked);
        expect(() => loadConfig(linked)).toThrow(/is inside the repo/);
    });

    it('refuses a config inside the worktrees', () => {
        const { own, write } = layout();
        const worktree = join(own, '.kanban-dispatch', 'worktrees', 'DEV-1-abc');
        fs.mkdirSync(worktree, { recursive: true });

        expect(() => loadConfig(write(worktree, { stateDir: join(own, '.kanban-dispatch') }))).toThrow(/is inside the repo/);
    });

    it.each([
        ['a relative path', 'bin/check-run'],
        ['a relative path with ./', './bin/check-run --strict'],
        ['an absolute path in the repo', 'REPO/bin/check-run'],
        ['a quoted absolute path in the repo', '"REPO/bin/check-run"'],
        ['a path outside that links into the repo', 'LINK'],
    ])('refuses a hook that runs %s', (_, command) => {
        const { repo, own, write } = layout();
        const link = join(own, 'linked-check');
        fs.symlinkSync(join(repo, 'bin', 'check-run'), link);
        const hook = command.replace('REPO', repo).replace('LINK', link);

        expect(() => loadConfig(write(own, { hooks: { after: hook } }))).toThrow(/The after hook runs .* which is in the repo/);
    });

    it('expands ~ and $HOME in a hook\'s script, and leaves other variables alone', () => {
        const { dir, own, write } = layout();
        const home = process.env.HOME;
        process.env.HOME = dir;
        onTestFinished(() => {
            process.env.HOME = home;
        });

        expect(() => loadConfig(write(own, { hooks: { after: '~/dispatch/check-run', afterMerge: '$HOME/dispatch/check-run', setup: '$TOOLS/setup' } }))).not.toThrow();
        expect(() => loadConfig(write(own, { hooks: { after: '~/repo/bin/check-run' } }))).toThrow(/which is in the repo or a worktree/);
    });
});
