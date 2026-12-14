import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';

type BoardArgs = { board: string; };
type ColumnArgs = BoardArgs & { column: string; };
type StatusArgs = ColumnArgs & { status: string; };
type TicketArgs = BoardArgs & { ticket: string };
type PartitionArgs = { prefix: string; partition: number };

export class FileStructure {
    private root: string;
    private fileType: string;

    constructor(root: string, fileType: string) {
        this.root = root;
        this.fileType = fileType;
    }

    boards = () => join(this.root, 'boards');
    board = (args: BoardArgs) => join(this.boards(), args.board);

    columns = (args: BoardArgs) => join(this.board(args), 'columns');
    column = (args: ColumnArgs) => join(this.columns(args), args.column);

    statuses = (args: ColumnArgs) => join(this.column(args), 'statuses');
    status = (args: StatusArgs) => join(this.statuses(args), args.status);
    statusTicket = (args: StatusArgs & TicketArgs) => join(this.status(args), args.ticket);

    tickets = (args: BoardArgs) => join(this.board(args), 'tickets');
    ticket = (args: TicketArgs) => join(this.tickets(args), args.ticket);

    // these take the ticket's folder, because it can be in tickets or in archives
    meta = (dir: string) => join(dir, 'meta.json');
    content = (dir: string) => join(dir, `ticket.${this.fileType}`);
    /** Moves, comments, blocks and takes, one JSON object per line. */
    log = (dir: string) => join(dir, 'log.jsonl');
    /** Files that agents add to a ticket, such as a spec or a review. Read and written directly. */
    attachments = (dir: string) => join(dir, 'attachments');

    archives = (args: BoardArgs) => join(this.board(args), 'archives');
    /** Grouped by the UTC day of the ticket's last update. */
    archive = (args: TicketArgs & { updatedAt: string }) => join(
        this.archives(args),
        ...new Date(args.updatedAt).toISOString().slice(0, 10).split('-'),
        args.ticket
    );

    /** Takes, moves and releases of every ticket, in one file per UTC day so old ones are easy to clean up. */
    activity = (args: BoardArgs) => join(this.board(args), 'activity');
    activityDay = (args: BoardArgs & { at: string }) => join(this.activity(args), `${args.at.slice(0, 10)}.jsonl`);

    /** One keyword index for all boards, in numbered files per board. */
    search = () => join(this.root, 'search');
    searchPartition = (args: PartitionArgs) => join(this.search(), `${partitionName(args)}.csv`);
    searchLock = (args: PartitionArgs) => join(this.root, 'locks', `search-${partitionName(args)}.lock`);

    /** Last ticket number handed out. */
    counter = (args: BoardArgs) => join(this.board(args), 'counter');

    locks = (args: BoardArgs) => join(this.board(args), 'locks');
    boardLock = (args: BoardArgs) => join(this.locks(args), 'board.lock');
    ticketLock = (args: TicketArgs) => join(this.locks(args), `${args.ticket}.lock`);
    /** Held while starting a ticket on a board with a WIP limit, so two of them can't both take the last spot. */
    wipLock = (args: BoardArgs) => join(this.locks(args), 'wip.lock');
    /** Held by pop when it may only take a ticket while few enough are taken. */
    popLock = (args: BoardArgs) => join(this.locks(args), 'pop.lock');
    /** Shared by every board, since tickets can block each other across boards. */
    blockLock = () => join(this.root, 'locks', 'block.lock');
}

function partitionName({ prefix, partition }: PartitionArgs): string {
    return `tickets-${prefix}-${String(partition).padStart(6, '0')}`;
}

export function childDirs(dir: string): string[] {
    return children(dir, (entry) => entry.isDirectory());
}

export function childFiles(dir: string): string[] {
    return children(dir, (entry) => entry.isFile());
}

export function childLinks(dir: string): string[] {
    return children(dir, (entry) => entry.isSymbolicLink());
}

export function isLink(path: string): boolean {
    return fs.lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

function children(dir: string, filter: (entry: fs.Dirent) => boolean): string[] {
    const entries = ignoreMissing(() => fs.readdirSync(dir, { withFileTypes: true })) ?? [];

    return entries.filter(filter).map((entry) => entry.name);
}

/** Readers see the old or the new contents, never half a file. */
export function writeAtomic(file: string, contents: string): void {
    const temp = `${file}.${randomUUID()}.tmp`;

    try {
        fs.writeFileSync(temp, contents);
        fs.renameSync(temp, file);
    } catch (error) {
        fs.rmSync(temp, { force: true });
        throw error;
    }
}

/** Runs fn, returning undefined when the file or folder it needs doesn't exist. */
export function ignoreMissing<T>(fn: () => T): T | undefined {
    try {
        return fn();
    } catch (error) {
        if (hasCode(error, 'ENOENT')) {
            return undefined;
        }

        throw error;
    }
}

export function hasCode(error: unknown, code: string): boolean {
    return error instanceof Error && 'code' in error && error.code === code;
}
