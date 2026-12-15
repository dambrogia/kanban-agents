import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { dirname } from 'node:path';
import type { Config } from '#src/config';
import type { Prompt } from '#src/prompt';

export type AgentResult = { code: number; timedOut: boolean; failure: 'usage' | 'auth' | 'other' | undefined };

/**
 * Runs the agent in the worktree, in its own process group, so a timeout stops it and everything it started.
 * The prompt goes in on stdin, and everything it prints goes to the log.
 */
export function runAgent(config: Config, prompt: Prompt, text: string, cwd: string, log: string,
    env: Record<string, string>, heartbeat: () => Promise<void>): Promise<AgentResult> {
    fs.mkdirSync(dirname(log), { recursive: true });

    const model = prompt.model ?? config.model;
    const args = [
        ...config.runner.args,
        ...(prompt.maxTurns === undefined ? [] : ['--max-turns', String(prompt.maxTurns)]),
        ...(prompt.agent === undefined ? [] : ['--agent', prompt.agent]),
        ...(model === undefined ? [] : ['--model', model]),
    ];
    const out = fs.openSync(log, 'w');
    // as another user, only the run's variables go along: sudo resets the rest, the dispatcher's token included.
    // They pass through the environment, not the command line, where other users could read the token
    const [command, commandArgs] = config.runAs === undefined
        ? [config.runner.command, args]
        : ['sudo', ['-n', '-H', '-u', config.runAs, `--preserve-env=${Object.keys(env).join(',')}`, '--', config.runner.command, ...args]];
    const childEnv = { ...process.env, ...env };
    const child = spawn(command, commandArgs, { cwd, detached: true, stdio: ['pipe', out, out], env: childEnv });
    fs.closeSync(out);

    const killGroup = (signal: NodeJS.Signals) => {
        try {
            process.kill(-child.pid!, signal);
        } catch {
            // already gone
        }
    };

    return new Promise((resolve) => {
        let timedOut = false;
        const timeout = setTimeout(() => {
            timedOut = true;
            killGroup('SIGTERM');
            setTimeout(() => killGroup('SIGKILL'), 10_000).unref();
        }, (prompt.timeoutMinutes ?? config.timeoutMinutes) * 60_000);
        // a missed heartbeat is not worth stopping the run for: the next one tries again
        const beat = setInterval(() => void heartbeat().catch(() => {}), config.heartbeatMinutes * 60_000);

        const done = (code: number) => {
            clearTimeout(timeout);
            clearInterval(beat);
            // whatever it started and left behind goes too
            killGroup('SIGKILL');
            resolve({ code, timedOut, failure: code === 0 ? undefined : classify(fs.readFileSync(log, 'utf8')) });
        };

        child.on('error', () => done(127));
        child.on('close', (code, signal) => done(code ?? (signal ? 128 : 1)));
        child.stdin!.on('error', () => {});
        child.stdin!.end(text);
    });
}

/** API error markers only, because the log can repeat the prompt. The same markers biz-auto's runner uses. */
export function classify(log: string): 'usage' | 'auth' | 'other' {
    if (log.includes('Failed to authenticate') && log.includes('api_error')) {
        return 'auth';
    }

    if (/rate_limit_error|overloaded_error|"api_error_status": ?429|usage limit reached/i.test(log)) {
        return 'usage';
    }

    return 'other';
}
