import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { ApiError, type KanbanClient } from '@kanban-agents/client';
import { excludeFromGit } from '#src/git';

/** What a file was when the run started: its sha256, or null if it wasn't there. */
export type Manifest = { markdown: string; attachments: Record<string, string> };

/** What the sync did, for the log and the run's result. */
export type SyncResult = {
    /** Files sent to the ticket. */
    sent: string[];
    /** Files someone else changed during the run as well. The agent's version is kept under another name. */
    conflicts: string[];
    /** Why the sync failed, such as a file over a size limit. The run fails with it. */
    failure?: string;
};

const MARKDOWN = 'ticket.md';
const ATTACHMENTS = 'attachments';

export const ticketDir = (worktree: string) => join(worktree, '.kanban', 'ticket');

/**
 * Writes the ticket's markdown and attachments into the worktree, where the agent edits them as plain files, and
 * returns what they were. .kanban/ is excluded from git, so none of it is committed.
 */
export async function writeTicketFiles(client: KanbanClient, id: string, worktree: string): Promise<Manifest> {
    const dir = ticketDir(worktree);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(join(dir, ATTACHMENTS), { recursive: true });
    excludeFromGit(worktree, '.kanban/');

    const markdown = await client.content(id);
    fs.writeFileSync(join(dir, MARKDOWN), markdown);

    const attachments: Record<string, string> = {};

    for (const info of await client.attachments(id)) {
        const file = join(dir, ATTACHMENTS, info.name);
        fs.mkdirSync(dirname(file), { recursive: true });
        fs.writeFileSync(file, await client.attachment(id, info.name));
        attachments[info.name] = info.sha256;
    }

    return { markdown: sha256(markdown), attachments };
}

/**
 * Sends back what the agent changed, with the agent's token, before the run commits or aborts:
 * - a changed or new file is written, if the ticket still has what the run started with;
 * - a deleted file is removed, under the same condition.
 *
 * Each write uses If-Match with the version it just read, so nothing that changes in between is overwritten.
 * When someone else changed the same file during the run, both are kept: the agent's version goes to
 * <name>.run-<run> beside it, and a comment says so.
 */
export async function syncTicketFiles(client: KanbanClient, id: string, run: string, worktree: string, before: Manifest): Promise<SyncResult> {
    const dir = ticketDir(worktree);
    const result: SyncResult = { sent: [], conflicts: [] };

    try {
        const markdown = readIfExists(join(dir, MARKDOWN));

        // a deleted ticket.md means nothing: a ticket always has markdown
        if (markdown !== undefined && sha256(markdown) !== before.markdown) {
            const sent = await retryOnConflict(async () => {
                const current = await client.contentWithVersion(id);

                if (sha256(current.content) !== before.markdown) {
                    return false;
                }

                await client.update(id, { content: markdown.toString('utf8') }, { ifVersion: current.version });
                return true;
            });

            if (sent) {
                result.sent.push(MARKDOWN);
            } else {
                await keepBoth(client, id, `ticket-run-${run}.md`, markdown);
                result.conflicts.push(MARKDOWN);
            }
        }

        const local = listFiles(join(dir, ATTACHMENTS));
        const names = new Set([...Object.keys(before.attachments), ...local]);

        for (const name of [...names].sort()) {
            const bytes = readIfExists(join(dir, ATTACHMENTS, name));
            const was = before.attachments[name];

            if (bytes === undefined ? was === undefined : sha256(bytes) === was) {
                continue;
            }

            const sent = await retryOnConflict(async () => {
                const current = await currentAttachment(client, id, name);

                if (current.sha !== was) {
                    return false;
                }

                if (bytes === undefined) {
                    await client.detach(id, name, { ifVersion: current.version });
                } else {
                    await client.attach(id, name, bytes, { ifVersion: current.version });
                }

                return true;
            });

            if (sent) {
                result.sent.push(`${ATTACHMENTS}/${name}`);
            } else if (bytes !== undefined) {
                await keepBoth(client, id, `${name}.run-${run}`, bytes);
                result.conflicts.push(`${ATTACHMENTS}/${name}`);
            } else {
                // the agent deleted it, someone else changed it: their change stays
                result.conflicts.push(`${ATTACHMENTS}/${name}`);
            }
        }

        if (result.conflicts.length > 0) {
            await client.comment(id, `Changed during the run by someone else as well: ${result.conflicts.join(', ')}. `
                + `The run's versions are kept as attachments with .run-${run} in their name, or as ticket-run-${run}.md`);
        }
    } catch (error) {
        // over a size limit, or an invalid name: the run fails, and says why
        if (error instanceof ApiError && (error.code === 8 || error.code === 1) && error.status !== 0) {
            return { ...result, failure: `the ticket's files could not be saved: ${error.message}` };
        }

        throw error;
    }

    return result;
}

/** The attachment's sha256, or undefined if there is none, with the ticket's version as of the read. */
async function currentAttachment(client: KanbanClient, id: string, name: string): Promise<{ sha: string | undefined; version: number }> {
    try {
        const { bytes, version } = await client.attachmentWithVersion(id, name);
        return { sha: sha256(bytes), version };
    } catch (error) {
        if (error instanceof ApiError && error.code === 3) {
            const { version } = await client.contentWithVersion(id);
            return { sha: undefined, version };
        }

        throw error;
    }
}

/** Saves the run's version of a file under another name. */
async function keepBoth(client: KanbanClient, id: string, name: string, bytes: Buffer): Promise<void> {
    await client.attach(id, name, bytes);
}

/**
 * Runs a read-then-write until it gets through without the ticket changing in between. Another change, such as a
 * heartbeat, raises the version without touching the file, so the check is simply made again.
 */
async function retryOnConflict(work: () => Promise<boolean>): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await work();
        } catch (error) {
            if (! (error instanceof ApiError && error.code === 5) || attempt >= 5) {
                throw error;
            }
        }
    }
}

function listFiles(dir: string): string[] {
    if (! fs.existsSync(dir)) {
        return [];
    }

    return fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })
        .filter((name) => fs.statSync(join(dir, name)).isFile())
        .map((name) => relative(dir, join(dir, name)).split('\\').join('/'));
}

function readIfExists(file: string): Buffer | undefined {
    return fs.existsSync(file) && fs.statSync(file).isFile() ? fs.readFileSync(file) : undefined;
}

function sha256(data: string | Uint8Array): string {
    return createHash('sha256').update(data).digest('hex');
}
