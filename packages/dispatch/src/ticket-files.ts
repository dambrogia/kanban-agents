import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { ApiError, type KanbanClient } from '@kanban-agents/client';
import { excludeFromGit, isTracked } from '#src/git';

/** What a file was when the run started: its sha256. */
export type Manifest = { markdown: string; attachments: Record<string, string> };

/** What the sync did, for the log and the run's result. */
export type SyncResult = {
    /** Files sent to the ticket. */
    sent: string[];
    /** Files someone else changed during the run as well. The agent's version is kept under another name. */
    conflicts: string[];
    /** Why the sync failed, such as a file over a size limit or a link. The run fails with it. */
    failure?: string;
};

/** The worktree's ticket folder isn't safe to use, such as when it is a link. The run fails with the reason. */
export class TicketFilesError extends Error {
    override name = 'TicketFilesError';
}

const MARKDOWN = 'ticket.md';
const ATTACHMENTS = 'attachments';
/** A file or folder name, in bytes, on most filesystems. */
const MAX_NAME_PART = 255;

export const ticketDir = (worktree: string) => join(worktree, '.kanban', 'ticket');

/**
 * Fails unless .kanban and .kanban/ticket are plain folders that git doesn't track, or don't exist yet. A link
 * there, which an earlier run could have committed, would make the dispatcher delete and write outside the worktree.
 */
export function checkTicketDir(worktree: string): void {
    for (const path of [join(worktree, '.kanban'), ticketDir(worktree)]) {
        const stat = fs.lstatSync(path, { throwIfNoEntry: false });

        if (stat !== undefined && ! stat.isDirectory()) {
            throw new TicketFilesError(`${relative(worktree, path)} in the worktree is a ${stat.isSymbolicLink() ? 'link' : 'file'}, not a folder, so the ticket's files can't be used`);
        }
    }

    if (isTracked(worktree, '.kanban')) {
        throw new TicketFilesError('.kanban is committed in the repository, so the ticket\'s files can\'t be used. Remove it from git');
    }
}

/**
 * Writes the ticket's markdown and attachments into the worktree, where the agent edits them as plain files, and
 * returns what they were. .kanban is excluded from git, so none of it is committed.
 */
export async function writeTicketFiles(client: KanbanClient, id: string, worktree: string): Promise<Manifest> {
    excludeFromGit(worktree, '/.kanban');
    checkTicketDir(worktree);

    const dir = ticketDir(worktree);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(join(dir, ATTACHMENTS), { recursive: true });

    const markdown = await client.content(id);
    fs.writeFileSync(join(dir, MARKDOWN), markdown);

    const { attachments: infos } = await client.ticket(id);
    const attachments: Record<string, string> = {};

    for (const info of infos) {
        const file = inside(join(dir, ATTACHMENTS), info.name);
        fs.mkdirSync(dirname(file), { recursive: true });
        fs.writeFileSync(file, await client.attachment(id, info.name));
        attachments[info.name] = info.sha256;
    }

    return { markdown: sha256(markdown), attachments };
}

/**
 * Sends back what the agent changed, with the agent's token, before the run commits or aborts:
 * - deletions first, so a folder can become a file and a file can change the case of its name;
 * - then changed and new files, if the ticket still has what the run started with, or already has the agent's version.
 *
 * Each write uses If-Match with the version it just read, so nothing that changes in between is overwritten.
 * When someone else changed the same file during the run, both are kept: the agent's version goes to
 * <name>.run-<run> beside it, and a comment says so. A deleted ticket.md is left alone: a ticket always has markdown.
 */
export async function syncTicketFiles(client: KanbanClient, id: string, run: string, worktree: string, before: Manifest): Promise<SyncResult> {
    const dir = ticketDir(worktree);
    const result: SyncResult = { sent: [], conflicts: [] };

    try {
        checkTicketDir(worktree);
        const limits = await client.limits();
        const local = walk(join(dir, ATTACHMENTS), limits.attachmentBytes);
        const markdownFile = walkFile(join(dir, MARKDOWN), limits.ticketBytes);

        // 1. the markdown
        if (markdownFile !== undefined && markdownFile.sha !== before.markdown) {
            const bytes = readPlain(join(dir, MARKDOWN));
            const text = decodeUtf8(bytes);
            const sent = await retryOnConflict(async () => {
                const current = await client.contentWithVersion(id);
                const sha = sha256(current.content);

                if (sha === markdownFile.sha) {
                    return true;
                }

                if (sha !== before.markdown) {
                    return false;
                }

                await client.update(id, { content: text }, { ifVersion: current.version });
                return true;
            });

            if (sent) {
                result.sent.push(MARKDOWN);
            } else {
                await keepBoth(client, id, `ticket-run-${run}.md`, bytes);
                result.conflicts.push(MARKDOWN);
            }
        }

        // 2. deletions, then 3. writes
        const deleted = Object.keys(before.attachments).filter((name) => ! local.has(name)).sort();
        const written = [...local.entries()].filter(([name, sha]) => sha !== before.attachments[name]).map(([name]) => name).sort();

        for (const name of deleted) {
            const sent = await retryOnConflict(async () => {
                const current = await client.ticket(id);
                const sha = current.attachments.find((info) => info.name === name)?.sha256;

                if (sha === undefined) {
                    return true;
                }

                if (sha !== before.attachments[name]) {
                    return false;
                }

                await client.detach(id, name, { ifVersion: current.version });
                return true;
            });

            if (sent) {
                result.sent.push(`${ATTACHMENTS}/${name}`);
            } else {
                // the agent deleted it, someone else changed it: their change stays
                result.conflicts.push(`${ATTACHMENTS}/${name}`);
            }
        }

        for (const name of written) {
            const bytes = readPlain(inside(join(dir, ATTACHMENTS), name));
            const sent = await retryOnConflict(async () => {
                const current = await client.ticket(id);
                const sha = current.attachments.find((info) => info.name === name)?.sha256;

                if (sha === local.get(name)) {
                    return true;
                }

                if (sha !== before.attachments[name]) {
                    return false;
                }

                await client.attach(id, name, bytes, { ifVersion: current.version });
                return true;
            });

            if (sent) {
                result.sent.push(`${ATTACHMENTS}/${name}`);
            } else {
                await keepBoth(client, id, runName(name, run), bytes);
                result.conflicts.push(`${ATTACHMENTS}/${name}`);
            }
        }

        if (result.conflicts.length > 0) {
            await client.comment(id, `Changed during the run by someone else as well: ${result.conflicts.join(', ')}. `
                + `The run's versions are kept as attachments with .run-${run} in their name, or as ticket-run-${run}.md`);
        }
    } catch (error) {
        if (error instanceof TicketFilesError) {
            return { ...result, failure: `the ticket's files could not be saved: ${error.message}` };
        }

        // the run's own doing: a file over a size limit, an invalid name, or a token that expired before the end
        if (error instanceof ApiError && [400, 401, 403, 413].includes(error.status)) {
            return { ...result, failure: `the ticket's files could not be saved: ${error.message}` };
        }

        throw error;
    }

    return result;
}

/**
 * Every regular file below a folder, by its name relative to it, with its sha256. Links and anything else that
 * isn't a file or a folder fail the sync: following them would send files from outside the worktree. Files over
 * the size limit fail it too, before they are read.
 */
function walk(root: string, maxBytes: number): Map<string, string> {
    const found = new Map<string, string>();
    const visit = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name);

            if (entry.isDirectory()) {
                visit(path);
            } else {
                const file = walkFile(path, maxBytes)!;
                found.set(relative(root, path).split(sep).join('/'), file.sha);
            }
        }
    };

    if (fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
        visit(root);
    }

    return found;
}

/** A regular file's sha256, or undefined if there is none. Fails on a link, anything else, or a file over maxBytes. */
function walkFile(path: string, maxBytes: number): { sha: string } | undefined {
    const stat = fs.lstatSync(path, { throwIfNoEntry: false });

    if (stat === undefined) {
        return undefined;
    }

    if (! stat.isFile()) {
        throw new TicketFilesError(`${path} is ${stat.isSymbolicLink() ? 'a link' : 'not a regular file'}. Only plain files are saved to the ticket`);
    }

    if (stat.size > maxBytes) {
        throw new TicketFilesError(`${path} is ${stat.size} bytes, but the most is ${maxBytes}`);
    }

    return { sha: sha256(readPlain(path)) };
}

/** Reads a file without following a link: one swapped in after the check isn't followed either. */
function readPlain(path: string): Buffer {
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);

    try {
        return fs.readFileSync(fd);
    } finally {
        fs.closeSync(fd);
    }
}

/** The path of name below dir. Fails if it would leave dir, such as with a .. in a name. */
function inside(dir: string, name: string): string {
    const path = resolve(dir, name);

    if (! path.startsWith(resolve(dir) + sep)) {
        throw new TicketFilesError(`The attachment name ${name} would be outside the ticket's folder`);
    }

    return path;
}

/** name.run-<run>, shortened so the last part still fits a file name. */
function runName(name: string, run: string): string {
    const suffix = `.run-${run}`;
    const parts = name.split('/');
    let last = parts.pop()!;

    while (Buffer.byteLength(last + suffix) > MAX_NAME_PART) {
        last = last.slice(0, -1);
    }

    return [...parts, last + suffix].join('/');
}

/** The markdown as text. Bytes that aren't UTF-8 would be changed by decoding, so they fail the sync. */
function decodeUtf8(bytes: Buffer): string {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        throw new TicketFilesError(`${MARKDOWN} isn't valid UTF-8`);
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

function sha256(data: string | Uint8Array): string {
    return createHash('sha256').update(data).digest('hex');
}
