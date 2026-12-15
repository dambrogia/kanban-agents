import * as fs from 'node:fs';
import { z } from 'zod';
import { sinkSchema, type SinkConfig } from '@kanban-agents/core';

const hostConfig = z.strictObject({
    /** The host's name in every message, such as stage. */
    host: z.string().min(1).max(40),
    /** Where codes and results go. At least one sink must take action, the level of a code. */
    notify: z.array(sinkSchema).min(1),
    /** The secrets the sinks name, such as TELEGRAM_BOT_TOKEN. The SSH session has no environment of its own. */
    env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string()).default({}),
    /** For request-repo: where to fetch the repository, its web page for links, and an SSH key the gate's SSH user can read. */
    repo: z.exactOptional(z.strictObject({
        url: z.string().min(1),
        web: z.url(),
        key: z.exactOptional(z.string().min(1)),
    })),
    /**
     * Optional: another user that scripts run as, unless root, through sudo -u. Left out, they run as the user the
     * gate's SSH key logs in as, without sudo.
     */
    runAs: z.exactOptional(z.string().regex(/^[a-z_][a-z0-9_-]*$/)),
    /** A request that isn't run within this time expires. */
    expiryHours: z.number().positive().max(24 * 30).default(48),
}).refine((config) => config.notify.some((sink) => sink.levels.includes('action')), 'one of the notify sinks must take the action level, which codes are sent at');

export type HostConfig = Omit<z.infer<typeof hostConfig>, 'notify'> & { notify: SinkConfig[] };

export class GateConfigError extends Error {
    override name = 'GateConfigError';
}

/** The host's config file, such as /etc/kanban-gate/config.json. */
export function readHostConfig(file: string): HostConfig {
    let raw: unknown;

    try {
        raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        throw new GateConfigError(`can't read ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }

    const parsed = hostConfig.safeParse(raw);

    if (! parsed.success) {
        throw new GateConfigError(`${file} is invalid: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`).join('; ')}`);
    }

    // sinks without a name are named by their type and position, as in the board config
    const notify = parsed.data.notify.map((sink, index) => ({ ...sink, name: sink.name ?? `${sink.type}-${index + 1}` }));
    return { ...parsed.data, notify };
}
