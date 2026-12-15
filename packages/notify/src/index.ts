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

/** How long one send may take. */
const TIMEOUT_MS = 10_000;

/** The sinks of a config. Secrets come from the environment, by the names the config gives. */
export function createSinks(configs: SinkConfig[], env: NodeJS.ProcessEnv = process.env): Sink[] {
    return configs.map((config) => {
        const send = config.type === 'telegram' ? telegram(config, env)
            : config.type === 'webhook' ? webhook(config, env)
            : command(config, env);

        return { name: config.name, levels: config.levels, send };
    });
}

/** "[action] DEV-12 …", one line per message, through the Bot API's sendMessage. */
function telegram(config: Extract<SinkConfig, { type: 'telegram' }>, env: NodeJS.ProcessEnv) {
    return async ({ level, message }: Message) => {
        const token = required(env, config.botTokenEnv);
        const chat = required(env, config.chatIdEnv);
        const response = await fetch(`${config.apiUrl ?? 'https://api.telegram.org'}/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: chat, text: `[${level}] ${message}` }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });

        if (! response.ok) {
            // the token is in the URL, so only the status and Telegram's description go into the error
            const description = await response.json().then((body) => (body as { description?: string }).description, () => undefined);
            throw new Error(`Telegram answered ${response.status}${description === undefined ? '' : `: ${description}`}`);
        }
    };
}

/**
 * POSTs the message as JSON. With secretEnv, X-Kanban-Signature is sha256=<hex HMAC of the body> with that secret,
 * so the receiver can tell it came from this server.
 */
function webhook(config: Extract<SinkConfig, { type: 'webhook' }>, env: NodeJS.ProcessEnv) {
    return async (message: Message) => {
        const body = JSON.stringify(message);
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };

        if (config.secretEnv !== undefined) {
            headers['X-Kanban-Signature'] = `sha256=${createHmac('sha256', required(env, config.secretEnv)).update(body).digest('hex')}`;
        }

        const response = await fetch(config.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });

        if (! response.ok) {
            throw new Error(`${config.url} answered ${response.status}`);
        }
    };
}

/** Runs the command through the shell, with the message in KANBAN_NOTIFY_LEVEL, _MESSAGE and _TICKET. Fails on a non-zero exit. */
function command(config: Extract<SinkConfig, { type: 'command' }>, env: NodeJS.ProcessEnv) {
    return ({ level, message, ticket }: Message) => new Promise<void>((resolve, reject) => {
        const child = spawn(config.run, {
            shell: true,
            stdio: ['ignore', 'ignore', 'pipe'],
            env: { ...env, KANBAN_NOTIFY_LEVEL: level, KANBAN_NOTIFY_MESSAGE: message, KANBAN_NOTIFY_TICKET: ticket ?? '' },
            timeout: TIMEOUT_MS,
            killSignal: 'SIGKILL',
        });
        let stderr = '';

        child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-500); });
        child.once('error', reject);
        child.once('close', (code, signal) => code === 0
            ? resolve()
            : reject(new Error(`${config.run} exited with ${code ?? signal}${stderr.trim() === '' ? '' : `: ${stderr.trim()}`}`)));
    });
}

function required(env: NodeJS.ProcessEnv, name: string): string {
    const value = env[name];

    if (value === undefined || value === '') {
        throw new Error(`${name} is not set on the server`);
    }

    return value;
}
