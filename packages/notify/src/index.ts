import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import type { Level, SinkConfig } from '@kanban-agents/core';

/** What a sink sends. */
export type Message = { key: string; level: Level; message: string; ticket?: string | undefined; at: string };

/** Somewhere notifications go. Send-only: nothing reads replies. Throws when it couldn't send, so it is tried again. */
export type Sink = {
    name: string;
    levels: Level[];
    send(message: Message): Promise<void>;
};

/**
 * A send that failed. permanent: trying again won't help, such as a message the sink refuses. retryAfterMs: the
 * sink asked to wait this long first.
 */
export class SinkError extends Error {
    override name = 'SinkError';

    constructor(message: string, public readonly permanent = false, public readonly retryAfterMs?: number) {
        super(message);
    }
}

/** How long one send may take. */
const TIMEOUT_MS = 10_000;

export type SinkOptions = {
    /** How long one send may take. 10 s unless a test needs less. */
    timeoutMs?: number | undefined;
};
/** Telegram's limit is 4096 characters. */
const TELEGRAM_MAX = 4000;

/**
 * The sinks of a config. Secrets come from the environment, by the names the config gives. Errors name the sink,
 * never its URL or token, as they are shown in the outbox.
 */
export function createSinks(configs: SinkConfig[], env: NodeJS.ProcessEnv = process.env, { timeoutMs = TIMEOUT_MS }: SinkOptions = {}): Sink[] {
    return configs.map((config) => {
        const send = config.type === 'telegram' ? telegram(config, env, timeoutMs)
            : config.type === 'webhook' ? webhook(config, env, timeoutMs)
            : command(config, env, timeoutMs);

        return { name: config.name, levels: config.levels, send };
    });
}

/** "[action] DEV-12 …", one line per message, through the Bot API's sendMessage. Cut to fit Telegram's limit. */
function telegram(config: Extract<SinkConfig, { type: 'telegram' }>, env: NodeJS.ProcessEnv, timeoutMs: number) {
    return async ({ level, message }: Message) => {
        const token = required(env, config.botTokenEnv);
        const chat = required(env, config.chatIdEnv);
        const text = `[${level}] ${message}`;
        const response = await fetch(`${config.apiUrl ?? 'https://api.telegram.org'}/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: chat, text: text.length > TELEGRAM_MAX ? `${text.slice(0, TELEGRAM_MAX)}…` : text }),
            signal: AbortSignal.timeout(timeoutMs),
        }).catch((error: unknown) => {
            // the error can't carry the URL, which has the token: only its kind
            throw new SinkError(`Telegram could not be reached: ${error instanceof Error ? error.name : 'error'}`);
        });

        if (! response.ok) {
            const body = await response.json().then((value) => value as { description?: string; parameters?: { retry_after?: number } }, () => undefined);
            const description = body?.description === undefined ? '' : `: ${body.description}`;
            const retryAfter = body?.parameters?.retry_after;

            throw new SinkError(`Telegram answered ${response.status}${description}`, isPermanent(response.status),
                retryAfter === undefined ? undefined : retryAfter * 1000);
        }
    };
}

/**
 * POSTs the message as JSON, to url or, for a URL that is a secret itself, to the one in urlEnv. With secretEnv,
 * X-Kanban-Signature is sha256=<hex HMAC of the body> with that secret, so the receiver can tell it came from this server.
 */
function webhook(config: Extract<SinkConfig, { type: 'webhook' }>, env: NodeJS.ProcessEnv, timeoutMs: number) {
    return async (message: Message) => {
        const url = config.url ?? required(env, config.urlEnv!);
        const body = JSON.stringify(message);
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };

        if (config.secretEnv !== undefined) {
            headers['X-Kanban-Signature'] = `sha256=${createHmac('sha256', required(env, config.secretEnv)).update(body).digest('hex')}`;
        }

        const response = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) }).catch((error: unknown) => {
            throw new SinkError(`the webhook could not be reached: ${error instanceof Error ? error.name : 'error'}`);
        });

        if (! response.ok) {
            const retryAfter = Number(response.headers.get('Retry-After'));
            throw new SinkError(`the webhook answered ${response.status}`, isPermanent(response.status),
                Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined);
        }
    };
}

/**
 * Runs the command through the shell, in its own process group, with the message in KANBAN_NOTIFY_LEVEL, _MESSAGE
 * and _TICKET. Quote them in the command: "$KANBAN_NOTIFY_MESSAGE". After the timeout, the whole group is killed,
 * including whatever the command started. Fails on a non-zero exit.
 */
function command(config: Extract<SinkConfig, { type: 'command' }>, env: NodeJS.ProcessEnv, timeoutMs: number) {
    return ({ level, message, ticket }: Message) => new Promise<void>((resolve, reject) => {
        // a NUL can't be in an environment variable
        const clean = (value: string) => value.replaceAll('\0', '');
        const child = spawn(config.run, {
            shell: true,
            detached: true,
            stdio: ['ignore', 'ignore', 'pipe'],
            env: { ...env, KANBAN_NOTIFY_LEVEL: level, KANBAN_NOTIFY_MESSAGE: clean(message), KANBAN_NOTIFY_TICKET: clean(ticket ?? '') },
        });
        let stderr = '';
        let settled = false;
        const settle = (error?: Error) => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);
            child.stderr.destroy();
            error === undefined ? resolve() : reject(error);
        };
        const timer = setTimeout(() => {
            try {
                process.kill(-child.pid!, 'SIGKILL');
            } catch {
                // already gone
            }

            settle(new SinkError(`the command took longer than ${timeoutMs / 1000} s`));
        }, timeoutMs);

        child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-300); });
        child.once('error', (error) => settle(new SinkError(`the command could not start: ${error.message}`)));
        child.once('exit', (code, signal) => settle(code === 0
            ? undefined
            : new SinkError(`the command exited with ${code ?? signal}${stderr.trim() === '' ? '' : `: ${stderr.trim()}`}`)));
    });
}

/** A client error, other than too many requests or a timeout, won't change by trying again. */
function isPermanent(status: number): boolean {
    return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
    const value = env[name];

    if (value === undefined || value === '') {
        throw new SinkError(`${name} is not set on the server`);
    }

    return value;
}
