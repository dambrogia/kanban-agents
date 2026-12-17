import { randomUUID } from 'node:crypto';
import { Board, type Column } from './board.js';
import type { KanbanConfig } from './config.js';
import { BlockedError, ConfigChangedError, ConflictError, ForbiddenError, InvalidError, MoveError, NotFoundError, TooLargeError, WipLimitError } from './errors.js';
import { checkLogEvent, type Activity, type LogEntry, type LogEvent, type LogRecord } from './log.js';
import type { RunDetails, RunOutcome, RunUsage } from './run.js';
import { parseSearch, type SearchResult } from './search.js';
import { describeBlockers, Snapshot, uniqueBoards, type BlockerState, type StaleTicket } from './snapshot.js';
import type { ActivityOptions, AttachmentInfo, Role, Storage, TokenScope, Tx } from './storage.js';
import { minutesFromNow, validateTicket, type Ticket, type TicketMeta } from './ticket.js';

export type TicketCreate = {
    title: string;
    /** Ascending: 1 comes first. */
    priority: number;
    /** Must be in the start column. Defaults to the first status there. */
    status?: string | undefined;
    tags?: Record<string, string> | undefined;
    assignees?: string[] | undefined;
    /** Keeps it out of the queue for this long. The default comes from the status. */
    delayMinutes?: number | undefined;
    content?: string | undefined;
    author?: string | undefined;
};

export type TicketUpdate = {
    title?: string | undefined;
    priority?: number | undefined;
    assignees?: string[] | undefined;
    /** Keeps it out of the queue for this long from now. Zero ends the wait. */
    delayMinutes?: number | undefined;
    content?: string | undefined;
};

export type MoveOptions = {
    /** Fails with a ConflictError unless the ticket is still in this status. */
    from?: string | undefined;
    author?: string | undefined;
    comment?: string | undefined;
    /** Who works on it next. Cleared when left out, as the old ones were for the old status. */
    assignees?: string[] | undefined;
    /** Work in the new status starts right away, so keep the ticket out of the queue. */
    take?: boolean | undefined;
    /** Keeps it out of the queue for this long. The default comes from the new status. */
    delayMinutes?: number | undefined;
    /**
     * Made by the owner. Only the owner may move a ticket out of a status where people do the work
     * (hitl set): that is how they answer.
     */
    owner?: boolean | undefined;
};

export type PopOptions = {
    /** Only these statuses. Each has to be on at least one of the boards. */
    statuses?: string[] | undefined;
    /**
     * Only take one while fewer tickets than this are taken on these boards together. A pop only checks its own
     * boards: if another group shares one of them, that group's pops use up room here too.
     */
    maxTaken?: number | undefined;
    /** Who takes it, for the log. */
    author?: string | undefined;
};

export type HealthOptions = {
    /** How far back to look. Longer than the time between two pulls, or it fails in between. */
    minutes: number;
    /** Tickets that should be pulled in that time, if any were waiting. */
    minPulled: number;
    /** With this many tickets taken, the board counts as busy even without new pulls. */
    minTaken?: number | undefined;
};

/** A ticket with what the rules say about it now. Lists leave out the markdown. */
export type TicketView<T extends TicketMeta = Ticket> = {
    ticket: T;
    column: string;
    /** In the end column. */
    finished: boolean;
    blocked: boolean;
    looping: boolean;
    visits: number;
    blockers: BlockerState[];
    /** Where it can move now, with when to choose each. */
    edges: Record<string, string>;
    /** Where it could move if the board wasn't at its WIP limit. */
    fullEdges: string[];
};

export type BoardSummary = { id: string; prefix: string; label: string; wip: number; wipLimit: number | null; workflow: string | null };

export type ColumnView = { column: Column; tickets: TicketView<TicketMeta>[] };

export type TicketDetails = { view: TicketView; attachments: AttachmentInfo[]; log: LogEntry[] };

type Change = {
    changes?: Partial<Ticket>;
    log?: LogEvent | LogEvent[];
};

/** An attachment name: relative, with / between folders, and no . or .. parts. */
const ATTACHMENT_NAME = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
/** So names fit on any filesystem once they are files: 255 bytes per folder or file name. */
const MAX_NAME_PART = 255;
const MAX_NAME = 1024;

/** Who calls, from their token. boards limits a dispatcher, and the agents it starts, to those boards: null or left out, every board. */
export type Actor = { tokenId: string; name: string; role: Role; scope: TokenScope | null; boards?: string[] | null | undefined };

/**
 * Fails unless the caller may change tickets on this board: a dispatcher limited to some boards, and the agents
 * it starts, only change tickets on those. Reading is open to every board.
 */
export function checkBoard(actor: Pick<Actor, 'name' | 'role' | 'boards'> | undefined, board: string, what: string): void {
    if (actor !== undefined && actor.role !== 'human' && actor.boards !== null && actor.boards !== undefined && ! actor.boards.includes(board)) {
        throw new ForbiddenError(`${actor.name} works on ${actor.boards.join(', ') || 'no boards'}, so it can't ${what} on ${board}`);
    }
}

export type KanbanOptions = {
    /**
     * Who calls. Every change is checked against their role, inside its transaction: an agent changes only the
     * ticket of its own run and the tickets its token created. Without an actor, the caller is trusted.
     */
    actor?: Actor | undefined;
    /** The version of the config. Writes fail with ConfigChangedError if the store has a newer one. */
    configVersion?: number | undefined;
};

type Allowed = Exclude<Role, 'human'>[];

/**
 * Everything that changes or reads tickets. Each call is one transaction: it loads the tickets the rules need,
 * checks the rules, and writes with the version it read, so concurrent callers can't both succeed on stale data.
 */
export class Kanban {
    constructor(private readonly storage: Storage, public readonly config: KanbanConfig, private readonly options: KanbanOptions = {}) {}

    /** The same operations, for this caller. */
    as(actor: Actor): Kanban {
        return new Kanban(this.storage, this.config, { ...this.options, actor });
    }

    private get actor(): Actor | undefined {
        return this.options.actor;
    }

    private get isOwner(): boolean {
        return this.actor?.role === 'human';
    }

    boards(): Board[] {
        return Board.all(this.config);
    }

    board(idOrPrefix: string): Board {
        return Board.find(this.config, idOrPrefix);
    }

    async boardSummaries(): Promise<BoardSummary[]> {
        return this.read((snapshot) => this.boards().map((board) => ({
            id: board.id,
            prefix: board.prefix,
            label: board.label,
            wip: snapshot.wip(board),
            wipLimit: board.wipLimit ?? null,
            workflow: board.workflow ?? null,
        })));
    }

    async createTicket(boardId: string, args: TicketCreate): Promise<TicketView> {
        const board = this.board(boardId);
        const status = args.status ?? board.firstStatus().id;

        if (! board.isStart(status)) {
            throw new InvalidError(`New tickets must be in the start column, but ${status} is not`);
        }

        this.checkContent(args.content);
        const at = new Date().toISOString();
        const draft: Ticket = {
            id: '',
            board: board.id,
            title: args.title,
            status,
            priority: args.priority,
            tags: args.tags ?? {},
            assignees: args.assignees ?? [],
            takenAt: null,
            waitUntil: minutesFromNow(args.delayMinutes ?? board.status(status).delayMinutes),
            blockedBy: [],
            hold: null,
            pendingMove: null,
            visits: { [status]: 1 },
            content: args.content ?? '',
            version: 1,
            createdBy: args.author ?? this.actor?.name ?? null,
            createdByToken: this.actor?.tokenId ?? null,
            createdAt: at,
            updatedAt: at,
            archivedAt: null,
        };
        // checked before a number is used up
        validateTicket(draft);
        checkBoard(this.actor, board.id, 'create tickets');

        return this.write(async (tx, snapshot) => {
            const ticket = validateTicket({ ...draft, id: `${board.prefix}-${await tx.nextNumber(board.prefix)}` });
            const hitl = board.status(status).hitl;
            await tx.insert(ticket, [{ entry: {
                at, type: 'create', status, author: ticket.createdBy ?? undefined, ...(hitl === false ? {} : { hitl }), ...this.who(),
            } }]);
            snapshot.set(ticket);

            // filed straight into a status where people decide, such as triage
            if (board.status(status).hitl !== false && ! this.isOwner) {
                await tx.outbox.add({
                    key: `waiting:${ticket.id}:${status}:${ticket.version}`,
                    level: 'action',
                    message: `${ticket.id} "${ticket.title}" is waiting on you in ${board.status(status).label}`,
                    ticket: ticket.id,
                }, at);
            }

            return this.view(snapshot, ticket);
        });
    }

    /** Finds archived tickets too. */
    async ticket(id: string): Promise<TicketView> {
        return this.read(async (snapshot, tx) => this.view(snapshot, await this.find(tx, snapshot, id)));
    }

    /** The ticket, its attachments and its log, as of one moment. */
    async details(id: string): Promise<TicketDetails> {
        return this.read(async (snapshot, tx) => {
            const ticket = await this.find(tx, snapshot, id);
            return { view: this.view(snapshot, ticket), attachments: await tx.attachments(ticket.id), log: await tx.log(ticket.id) };
        });
    }

    async log(id: string): Promise<LogEntry[]> {
        return this.read(async (snapshot, tx) => tx.log((await this.find(tx, snapshot, id)).id));
    }

    /**
     * Moves the ticket along an edge. While it is held, the move is only checked and recorded as
     * pendingMove, until whoever holds it commits or aborts.
     */
    async move(id: string, to: string, { from, ...options }: MoveOptions = {}): Promise<TicketView> {
        options = { ...options, author: options.author ?? this.actor?.name, owner: options.owner || this.isOwner };

        return this.write(async (tx, snapshot) => {
            const ticket = await this.writable(tx, snapshot, id, ['agent']);

            if (from !== undefined && from !== ticket.status) {
                throw new ConflictError(`${id}: expected status ${from}, but it is now ${ticket.status}`);
            }

            if (options.delayMinutes && options.take) {
                throw new InvalidError(`${id} can't be taken and delayed at the same time`);
            }

            if (options.delayMinutes && snapshot.boardOf(ticket).isEnd(to)) {
                throw new InvalidError(`${id} can't be delayed in ${to}, because it is finished there`);
            }

            if (! options.owner && snapshot.boardOf(ticket).status(ticket.status).hitl !== false) {
                throw new ForbiddenError(`${id} is in ${ticket.status}, where people decide. Only the owner can move it on`);
            }

            return this.view(snapshot, await this.applyMove(tx, snapshot, ticket, to, options, false));
        });
    }

    /**
     * Ends the hold. A move made while it was held is applied now, and checked again first. The run's agent
     * tokens are revoked in the same transaction.
     */
    async commit(id: string, usage?: RunUsage, author = this.actor?.name): Promise<TicketView> {
        return this.write(async (tx, snapshot) => {
            const ticket = await this.writable(tx, snapshot, id, ['dispatcher'], { holder: true });
            const by = holder(ticket);
            await tx.tokens.revokeForTicket(id, new Date().toISOString());

            if (ticket.pendingMove === null) {
                const saved = await this.save(tx, snapshot, ticket, {
                    changes: { hold: null },
                    log: { type: 'commit', by, author, run: ticket.hold?.run },
                });
                await this.endRun(tx, ticket, saved, 'committed', usage);

                return this.view(snapshot, saved);
            }

            // the move was checked when it was recorded, including who may make it
            const { to, at: _at, ...options } = ticket.pendingMove;
            const saved = await this.applyMove(tx, snapshot, ticket, to, { ...options, author: options.author ?? author }, true);
            await this.endRun(tx, ticket, saved, 'moved', usage);

            return this.view(snapshot, saved);
        });
    }

    /**
     * Ends the hold without applying a move made while held, and puts the ticket back in the queue. The run's
     * agent tokens are revoked in the same transaction.
     */
    async abort(id: string, reason: string, { outcome = 'aborted', usage }: { outcome?: RunOutcome | undefined; usage?: RunUsage | undefined } = {}, author = this.actor?.name): Promise<TicketView> {
        return this.write(async (tx, snapshot) => {
            const ticket = await this.writable(tx, snapshot, id, ['dispatcher'], { holder: true });
            const by = holder(ticket);
            await tx.tokens.revokeForTicket(id, new Date().toISOString());

            const saved = await this.save(tx, snapshot, ticket, {
                changes: { hold: null, pendingMove: null, takenAt: null },
                log: { type: 'abort', reason, discarded: ticket.pendingMove?.to, by, author, run: ticket.hold?.run },
            });
            await this.endRun(tx, ticket, saved, outcome, usage);

            return this.view(snapshot, saved);
        });
    }

    /**
     * Keeps the ticket out of the queue, and makes moves wait, until commit or abort. It has to be taken first.
     * The hold records the caller's token, so only they end it. It also starts the run's row, in the same
     * transaction: with the details it is given, or with only an id the server makes, so no hold goes unrecorded.
     */
    async hold(id: string, by: string, run: RunDetails = {}): Promise<TicketView> {
        const token = this.actor?.tokenId;

        return this.write(async (tx, snapshot) => {
            const ticket = await this.writable(tx, snapshot, id, ['dispatcher']);

            if (ticket.hold !== null) {
                throw new ConflictError(`${id} is already held by ${ticket.hold.by} since ${ticket.hold.at}`);
            }

            if (ticket.takenAt === null) {
                throw new ConflictError(`${id} has to be taken before it can be held`);
            }

            const at = new Date().toISOString();
            const runId = run.id ?? randomUUID();
            const saved = await this.save(tx, snapshot, ticket, {
                changes: { hold: { by, at, run: runId, ...(token === undefined ? {} : { token }) } },
                log: { type: 'hold', by, author: this.actor?.name, run: runId },
            });
            await tx.runs.start({
                id: runId,
                ticket: ticket.id,
                board: ticket.board,
                dispatcher: this.actor?.name ?? by,
                holder: by,
                startStatus: ticket.status,
                agent: run.agent ?? null,
                model: run.model ?? null,
                attempt: run.attempt ?? null,
                startedAt: at,
            });

            return this.view(snapshot, saved);
        });
    }

    /** Shows that whoever works on the ticket is still alive, and restarts its stale clock. */
    async heartbeat(id: string, author = this.actor?.name): Promise<TicketView> {
        return this.change(id, ['dispatcher'], (ticket) => ({ log: { type: 'heartbeat', status: ticket.status, author } }), { holder: true });
    }

    /** Keeps the ticket out of the queue for this long from now. Zero ends the wait. For dispatchers. */
    async delay(id: string, minutes: number): Promise<TicketView> {
        return this.change(id, ['dispatcher'], () => ({ changes: { waitUntil: minutesFromNow(minutes) } }));
    }

    /** Replaces who works on it next. For dispatchers. */
    async assign(id: string, assignees: string[]): Promise<TicketView> {
        return this.change(id, ['dispatcher'], () => ({ changes: { assignees } }));
    }

    /** With ifVersion, fails with a ConflictError unless the ticket is still at that version. */
    async update(id: string, { content, delayMinutes, ...fields }: TicketUpdate, { ifVersion }: { ifVersion?: number | undefined } = {}): Promise<TicketView> {
        this.checkContent(content);
        const changes = Object.fromEntries(
            Object.entries({
                ...fields,
                content,
                waitUntil: delayMinutes === undefined ? undefined : minutesFromNow(delayMinutes),
            }).filter(([, value]) => value !== undefined)
        );

        return this.change(id, ['agent'], () => ({ changes }), { ifVersion });
    }

    /** Fails if the ticket already has a tag with this name, unless overwrite is set. */
    async addTag(id: string, name: string, value: string, { overwrite = false } = {}): Promise<TicketView> {
        return this.change(id, ['agent'], (ticket) => {
            if (! overwrite && Object.hasOwn(ticket.tags, name)) {
                throw new ConflictError(`${id} already has the tag ${name}:${ticket.tags[name]}. Use --overwrite to replace it`);
            }

            return { changes: { tags: { ...ticket.tags, [name]: value } } };
        });
    }

    async removeTag(id: string, name: string): Promise<TicketView> {
        return this.change(id, ['agent'], (ticket) => {
            if (! Object.hasOwn(ticket.tags, name)) {
                throw new NotFoundError(`${id} has no tag ${name}`);
            }

            const { [name]: _removed, ...tags } = ticket.tags;
            return { changes: { tags } };
        });
    }

    /** Anyone may comment on any ticket. */
    async comment(id: string, author: string, comment: string): Promise<TicketView> {
        return this.write(async (tx, snapshot) => {
            const ticket = await this.find(tx, snapshot, id);
            notArchived(ticket);
            checkBoard(this.actor, ticket.board, `comment on ${ticket.id}`);

            return this.view(snapshot, await this.save(tx, snapshot, ticket, { log: { type: 'comment', author, comment } }));
        });
    }

    /** Puts a taken ticket back in the queue, e.g. after its agent died. */
    async release(id: string, author = this.actor?.name): Promise<TicketView> {
        return this.change(id, ['dispatcher'], (ticket) => {
            if (ticket.takenAt === null) {
                throw new InvalidError(`${id} is not taken`);
            }

            if (ticket.hold !== null) {
                throw new ConflictError(`${id} is held by ${ticket.hold.by}. Use abort to end the hold`);
            }

            return { changes: { takenAt: null }, log: { type: 'release', author } };
        });
    }

    /** Without a ticket, the reason says what it waits on. Blocking by the same ticket again replaces the reason. */
    async block(id: string, by: { ticket?: string | undefined; reason?: string | undefined }, author = this.actor?.name): Promise<TicketView> {
        return this.write(async (tx, snapshot) => {
            const ticket = await this.writable(tx, snapshot, id, ['agent', 'dispatcher']);

            if (by.ticket !== undefined) {
                await this.checkBlocker(tx, snapshot, ticket, by.ticket);
            }

            if (snapshot.isFinished(ticket)) {
                throw new InvalidError(`${id} is already ${ticket.status}`);
            }

            const others = ticket.blockedBy.filter((blocker) => blocker.ticket === undefined || blocker.ticket !== by.ticket);
            const blocker = Object.fromEntries(Object.entries(by).filter(([, value]) => value !== undefined));

            const saved = await this.save(tx, snapshot, ticket, {
                changes: { blockedBy: [...others, { ...blocker, at: new Date().toISOString() }] },
                log: { type: 'block', ...by, author },
            });

            // an agent asking the owner for something: only a person can lift a blocker that isn't a ticket
            if (by.ticket === undefined && by.reason !== undefined && this.actor?.role === 'agent') {
                await tx.outbox.add({
                    key: `asks:${id}:${saved.version}`,
                    level: 'action',
                    message: `${id} "${saved.title}" is waiting on you: ${by.reason}`,
                    ticket: id,
                }, saved.updatedAt);
            }

            return this.view(snapshot, saved);
        });
    }

    /** Without a ticket, removes the blockers that aren't tickets. Only the owner may do that: they wait on people. */
    async unblock(id: string, blocker?: string, author = this.actor?.name, { owner = false }: { owner?: boolean } = {}): Promise<TicketView> {
        if (blocker === undefined && ! owner && ! this.isOwner) {
            throw new ForbiddenError(`Only the owner can lift ${id}'s blockers that aren't tickets: they wait on people`);
        }

        return this.change(id, ['agent'], (ticket) => {
            const blockedBy = ticket.blockedBy.filter((existing) => existing.ticket !== blocker);

            if (blockedBy.length === ticket.blockedBy.length) {
                throw new NotFoundError(`${id} is not blocked by ${blocker ?? 'anything other than tickets'}`);
            }

            return { changes: { blockedBy }, log: { type: 'unblock', ticket: blocker, author } };
        });
    }

    /** The next tickets to work on, without taking them. Several boards are one queue. */
    async peek(boardIds: string[], { statuses, count = 1 }: { statuses?: string[] | undefined; count?: number } = {}): Promise<TicketView<TicketMeta>[]> {
        const boards = boardIds.map((id) => this.board(id));

        return this.read((snapshot) => snapshot.queueOf(boards, statuses).slice(0, count).map((ticket) => this.view(snapshot, ticket)));
    }

    /** Takes the next ticket from these boards, so nobody else gets it. Its status stays the same. */
    async pop(boardIds: string[], { statuses, maxTaken, author = this.actor?.name }: PopOptions = {}): Promise<TicketView | undefined> {
        const boards = uniqueBoards(boardIds.map((id) => this.board(id)));
        this.allow('pop tickets', ['dispatcher']);
        boards.forEach((board) => checkBoard(this.actor, board.id, 'pop tickets'));

        return this.write(async (tx, snapshot) => {
            const queue = snapshot.queueOf(boards, statuses);
            const taken = boards.reduce((sum, board) => sum + snapshot.taken(board).length, 0);
            const next = queue[0];

            if (next === undefined || (maxTaken !== undefined && taken >= maxTaken)) {
                return undefined;
            }

            return this.view(snapshot, await this.save(tx, snapshot, next, {
                changes: { takenAt: new Date().toISOString() },
                log: { type: 'take', author },
            }));
        });
    }

    /** The tickets in each column. Finished ones show the latest first, the others the next to work on first. */
    async columns(boardId: string, { tags }: { tags?: Record<string, string> | undefined } = {}): Promise<ColumnView[]> {
        const board = this.board(boardId);

        return this.read((snapshot) => board.columns().map((column) => ({
            column,
            tickets: snapshot.inColumn(board, column)
                .filter((ticket) => tags === undefined || hasTags(ticket, tags))
                .sort((a, b) => column.end ? b.updatedAt.localeCompare(a.updatedAt) : 0)
                .map((ticket) => this.view(snapshot, ticket)),
        })));
    }

    async wip(boardId: string): Promise<number> {
        const board = this.board(boardId);
        return this.read((snapshot) => snapshot.wip(board));
    }

    async blocked(boardId: string): Promise<TicketView<TicketMeta>[]> {
        const board = this.board(boardId);
        return this.read((snapshot) => snapshot.blocked(board).map((ticket) => this.view(snapshot, ticket)));
    }

    async stale(boardId: string): Promise<StaleTicket[]> {
        const board = this.board(boardId);
        return this.read((snapshot) => snapshot.stale(board));
    }

    /** Takes, moves and releases on the board, oldest first. */
    async activity(boardId: string, options: ActivityOptions = {}): Promise<Activity[]> {
        const board = this.board(boardId);
        return this.read((_, tx) => tx.activity(board.id, options));
    }

    /** Whether work gets done, with the numbers behind it. */
    async health(boardId: string, { minutes, minPulled, minTaken }: HealthOptions) {
        const board = this.board(boardId);

        return this.read(async (snapshot, tx) => {
            const since = new Date(Date.now() - minutes * 60_000);
            const tickets = snapshot.unfinished(board);
            const queue = snapshot.queue(board);
            const activity = await tx.activity(board.id, { since });
            const stale = snapshot.stale(board).map(({ ticket }) => ticket.id);
            const looping = tickets.filter((ticket) => snapshot.isLooping(ticket)).map((ticket) => ticket.id);

            const taken = snapshot.taken(board).length;
            const blocked = tickets.filter((ticket) => snapshot.isBlocked(ticket)).length;
            const delayed = tickets.filter((ticket) => snapshot.isDelayed(ticket)).length;
            const withPeople = tickets.filter((ticket) => board.status(ticket.status).hitl !== false && ! snapshot.isBlocked(ticket)).length;
            const pulled = activity.filter((entry) => entry.pulled).length;
            const moved = activity.filter((entry) => entry.type === 'move').length;

            // a ticket that only just arrived can't have been pulled yet
            const waiting = queue.filter((ticket) => snapshot.idleSince(ticket) <= since.getTime()).length;
            const busy = minTaken !== undefined && taken >= minTaken;
            const problems: string[] = [];

            if (waiting > 0 && pulled < minPulled && ! busy) {
                problems.push(`pulled ${pulled} of at least ${minPulled} in ${minutes} minutes, while ${waiting} waited in the queue all that time`);
            }

            if (tickets.length > 0 && queue.length + taken + delayed + withPeople === 0) {
                problems.push(`stuck: none of the ${tickets.length} unfinished tickets can be worked on, ${blocked} are blocked`);
            }

            if (stale.length > 0) {
                problems.push(`stale: ${stale.join(', ')}`);
            }

            if (looping.length > 0) {
                problems.push(`looping: ${looping.join(', ')}`);
            }

            return {
                healthy: problems.length === 0,
                problems,
                minutes,
                pulled,
                moved,
                queue: queue.length,
                taken,
                delayed,
                blocked,
                withPeople,
                stale,
                looping,
            };
        });
    }

    /** Archives finished tickets without activity for this many days. All boards when none are given. Returns the archived ones. */
    async archive(boardIds: string[] | undefined, days: number): Promise<Ticket[]> {
        const boards = (boardIds ?? this.boards().map((board) => board.id)).map((id) => this.board(id));
        this.allow('archive tickets', []);
        const cutoff = Date.now() - days * 24 * 3_600_000;

        return this.write(async (tx, snapshot) => {
            const archived: Ticket[] = [];
            const at = new Date().toISOString();

            for (const board of boards) {
                const done = board.columns().filter((column) => column.end).flatMap((column) => snapshot.inColumn(board, column));

                for (const ticket of done.filter((ticket) => Date.parse(ticket.updatedAt) <= cutoff)) {
                    // updatedAt stays, so it still says when the ticket was last active
                    archived.push(await this.save(tx, snapshot, ticket, { changes: { archivedAt: at }, log: { type: 'archive' } }, { keepUpdatedAt: true }));
                }
            }

            return archived;
        });
    }

    /** Ranked by how well they match. */
    async search(query: string, options: { boards?: string[] | undefined; archived?: boolean | undefined; limit?: number | undefined } = {}): Promise<SearchResult> {
        const parsed = parseSearch(query);
        const boards = options.boards?.map((id) => this.board(id).id);

        return this.read((_, tx) => tx.search(parsed, { boards, archived: options.archived, limit: options.limit ?? 20 }));
    }

    async attachments(id: string): Promise<AttachmentInfo[]> {
        return this.read(async (snapshot, tx) => tx.attachments((await this.find(tx, snapshot, id)).id));
    }

    /** With the ticket's version as of the read. */
    async attachment(id: string, name: string): Promise<{ info: AttachmentInfo; bytes: Uint8Array; version: number }> {
        return this.read(async (snapshot, tx) => {
            const ticket = await this.find(tx, snapshot, id);
            const found = await tx.attachment(ticket.id, name);

            if (found === undefined) {
                throw new NotFoundError(`${id} has no attachment ${name}`);
            }

            return { ...found, version: ticket.version };
        });
    }

    /**
     * Adds or replaces an attachment. Logged, and raises the ticket's version like any other change, which it
     * returns. With ifVersion, fails with a ConflictError unless the ticket is still at that version.
     */
    async attach(id: string, name: string, bytes: Uint8Array, { ifVersion }: { ifVersion?: number | undefined } = {}): Promise<{ attachment: AttachmentInfo; version: number }> {
        checkAttachmentName(name);
        const { attachmentBytes, ticketAttachmentBytes } = this.config.limits;

        if (bytes.byteLength > attachmentBytes) {
            throw new TooLargeError(`${name} is ${bytes.byteLength} bytes, but the most for one attachment is ${attachmentBytes}`);
        }

        return this.write(async (tx, snapshot) => {
            const ticket = await this.writable(tx, snapshot, id, ['agent'], { ifVersion });
            const others = (await tx.attachments(ticket.id)).filter((info) => info.name !== name);
            const lower = name.toLowerCase();
            // each would be a different file on some filesystems and the same on others
            const sameButCase = others.find((info) => info.name.toLowerCase() === lower);
            // one would have to be a file and a folder at once
            const nested = others.find((info) => info.name.toLowerCase().startsWith(`${lower}/`) || lower.startsWith(`${info.name.toLowerCase()}/`));
            const total = others.reduce((sum, info) => sum + info.bytes, bytes.byteLength);

            if (sameButCase !== undefined) {
                throw new InvalidError(`${id} already has ${sameButCase.name}, which differs from ${name} only in case`);
            }

            if (nested !== undefined) {
                throw new InvalidError(`${name} and ${nested.name} can't both be attachments: one would be a folder of the other`);
            }

            if (total > ticketAttachmentBytes) {
                throw new TooLargeError(`${id}'s attachments would be ${total} bytes, but the most is ${ticketAttachmentBytes}`);
            }

            const attachment = await tx.putAttachment(ticket.id, name, bytes, new Date().toISOString());
            const saved = await this.save(tx, snapshot, ticket, { log: { type: 'attach', name, bytes: bytes.byteLength } });

            return { attachment, version: saved.version };
        });
    }

    /** Returns the attachments left, and the ticket's new version. */
    async detach(id: string, name: string, { ifVersion }: { ifVersion?: number | undefined } = {}): Promise<{ attachments: AttachmentInfo[]; version: number }> {
        return this.write(async (tx, snapshot) => {
            const ticket = await this.writable(tx, snapshot, id, ['agent'], { ifVersion });

            if (! await tx.deleteAttachment(ticket.id, name)) {
                throw new NotFoundError(`${id} has no attachment ${name}`);
            }

            const saved = await this.save(tx, snapshot, ticket, { log: { type: 'detach', name } });

            return { attachments: await tx.attachments(ticket.id), version: saved.version };
        });
    }

    private view<T extends TicketMeta>(snapshot: Snapshot, ticket: T): TicketView<T> {
        const board = snapshot.boardOf(ticket);
        const archived = ticket.archivedAt !== null;

        return {
            ticket,
            column: board.columnOf(ticket.status).id,
            finished: board.isEnd(ticket.status),
            blocked: snapshot.isBlocked(ticket),
            looping: snapshot.isLooping(ticket),
            visits: snapshot.visits(ticket),
            blockers: snapshot.blockers(ticket),
            edges: archived ? {} : snapshot.edges(ticket),
            fullEdges: archived ? [] : snapshot.fullEdges(ticket),
        };
    }

    private checkContent(content: string | undefined): void {
        const bytes = Buffer.byteLength(content ?? '');
        const limit = this.config.limits.ticketBytes;

        if (bytes > limit) {
            throw new TooLargeError(`The ticket's markdown is ${bytes} bytes, but the most is ${limit}. Put the rest in an attachment`);
        }
    }

    private async read<T>(work: (snapshot: Snapshot, tx: Tx) => T | Promise<T>): Promise<T> {
        return this.storage.transaction(async (tx) => work(await Snapshot.load(tx, this.config), tx), { readonly: true });
    }

    /**
     * Runs a writing transaction. With a configVersion, it first checks that the config is still current, inside
     * the transaction, so a write can never use a config that another process has replaced.
     */
    private async write<T>(work: (tx: Tx, snapshot: Snapshot) => Promise<T>): Promise<T> {
        return this.storage.transaction(async (tx) => {
            const expected = this.options.configVersion;

            if (expected !== undefined) {
                const current = await tx.configs.current();

                if (current?.version !== expected) {
                    throw new ConfigChangedError(`The board config changed to version ${current?.version} while this ran. Try again`);
                }
            }

            return work(tx, await Snapshot.load(tx, this.config));
        });
    }

    private async change(id: string, allowed: Allowed, fn: (ticket: Ticket) => Change, options: WritableOptions = {}): Promise<TicketView> {
        return this.write(async (tx, snapshot) => {
            const ticket = await this.writable(tx, snapshot, id, allowed, options);
            return this.view(snapshot, await this.save(tx, snapshot, ticket, fn(ticket)));
        });
    }

    /** Fails unless the caller is the owner or has one of these roles. For operations not on one ticket. */
    private allow(what: string, allowed: Allowed): void {
        const actor = this.actor;

        if (actor !== undefined && actor.role !== 'human' && ! allowed.includes(actor.role)) {
            throw new ForbiddenError(`${actor.name} is ${article(actor.role)} ${actor.role}, and can't ${what}`);
        }
    }

    /**
     * Fails unless the caller may change this ticket. The owner may change any. A dispatcher, if allowed, any on
     * its boards, except that only the one holding a ticket ends or extends its run. An agent, if allowed, only the ticket of
     * its own run while that run holds it, and the tickets its token created while nobody holds them.
     */
    private authorize(ticket: TicketMeta, allowed: Allowed, { holder = false }: { holder?: boolean | undefined }): void {
        const actor = this.actor;

        if (actor === undefined || actor.role === 'human') {
            return;
        }

        this.allow(`change ${ticket.id} this way`, allowed);
        checkBoard(actor, ticket.board, `change ${ticket.id}`);

        if (actor.role === 'dispatcher' && holder && ticket.hold?.token !== undefined && ticket.hold.token !== actor.tokenId) {
            throw new ForbiddenError(`${ticket.id} is held by another dispatcher's run (${ticket.hold.by})`);
        }

        if (actor.role === 'agent') {
            const ownRun = actor.scope?.ticket === ticket.id && ticket.hold !== null && ticket.hold.at === actor.scope.holdAt;
            const created = ticket.createdByToken === actor.tokenId && ticket.hold === null;

            if (! ownRun && ! created) {
                throw new ForbiddenError(actor.scope?.ticket === ticket.id
                    ? `${actor.name}'s run on ${ticket.id} is over`
                    : `${actor.name} works on ${actor.scope?.ticket}, so it can't change ${ticket.id}`);
            }
        }
    }

    /** The whole ticket, archived or not. */
    private async find(tx: Tx, snapshot: Snapshot, id: string): Promise<Ticket> {
        const board = Board.ofTicket(this.config, id);
        const ticket = await tx.ticket(id);

        if (ticket === undefined) {
            throw new NotFoundError(`Ticket ${id} is not on board ${board.id}`);
        }

        // an archived ticket isn't in the snapshot, and nor are the archived tickets that blocked it
        const missing = ticket.blockedBy.flatMap((blocker) => blocker.ticket ?? []).filter((blocker) => snapshot.get(blocker) === undefined);

        if (missing.length > 0) {
            (await tx.tickets({ ids: missing })).forEach((blocker) => snapshot.set(blocker));
        }

        snapshot.set(ticket);

        return ticket;
    }

    /** The ticket, if it isn't archived, the caller may change it, and it is at ifVersion if given. */
    private async writable(tx: Tx, snapshot: Snapshot, id: string, allowed: Allowed, { holder, ifVersion }: WritableOptions = {}): Promise<Ticket> {
        const ticket = await this.find(tx, snapshot, id);
        notArchived(ticket);
        this.authorize(ticket, allowed, { holder });

        if (ifVersion !== undefined && ticket.version !== ifVersion) {
            throw new ConflictError(`${id} is at version ${ticket.version}, not ${ifVersion}: someone changed it since you read it`);
        }

        return ticket;
    }

    /**
     * Writes the changes and the log, and the board's activity for a take, move or release. The snapshot has no
     * markdown, so the whole ticket is read again first.
     */
    /** Who writes a log entry. An agent's name only embeds its agent and run, so they come from its token. */
    private who(): Pick<LogEntry, 'role' | 'agent' | 'run'> {
        const actor = this.actor;

        return actor === undefined ? {} : {
            role: actor.role,
            ...(actor.role === 'agent' && actor.scope !== null ? { agent: actor.scope.agent, run: actor.scope.run } : {}),
        };
    }

    private async save(tx: Tx, snapshot: Snapshot, ticket: TicketMeta, { changes = {}, log }: Change, { keepUpdatedAt = false } = {}): Promise<Ticket> {
        const events = log === undefined ? [] : [log].flat();
        const at = new Date().toISOString();
        // checked up front so a bad field doesn't leave only part of it written
        events.forEach(checkLogEvent);
        const current = await tx.ticket(ticket.id);

        if (current === undefined) {
            throw new NotFoundError(`Ticket ${ticket.id} no longer exists`);
        }

        if (current.version !== ticket.version) {
            throw new ConflictError(`${ticket.id} changed since it was read: it is at version ${current.version}, not ${ticket.version}`);
        }

        const updated = validateTicket({ ...current, ...changes, updatedAt: keepUpdatedAt ? current.updatedAt : at, version: current.version + 1 });

        // one activity line per write, on the take, move or release. An abort hands the ticket back, so it counts as a release
        const index = events.findIndex((event) => ['take', 'move', 'release', 'abort'].includes(event.type));
        const cause = events[index];
        const activity: Activity | undefined = cause && {
            at,
            ticket: ticket.id,
            type: cause.type === 'abort' ? 'release' : cause.type as Activity['type'],
            from: ticket.status,
            to: updated.status,
            pulled: ticket.takenAt === null && updated.takenAt !== null,
            author: cause.author,
        };
        const who = this.who();
        const records: LogRecord[] = events.map((event, position) => ({
            // after the event, so type stays the second key, where an import's validation puts it
            entry: { at, ...event, ...who },
            activity: position === index ? activity : undefined,
        }));

        const saved = await tx.update(updated, current.version, records);
        snapshot.set(saved);

        return saved;
    }

    private async applyMove(tx: Tx, snapshot: Snapshot, ticket: TicketMeta, to: string, options: MoveOptions, commit: boolean): Promise<Ticket> {
        const board = snapshot.boardOf(ticket);
        const from = ticket.status;

        if (! board.canMove(from, to)) {
            throw new MoveError(ticket.id, from, to, Object.keys(snapshot.edges(ticket)));
        }

        // a blocked ticket can still be dropped
        if (snapshot.isBlocked(ticket) && ! board.isEnd(to)) {
            throw new BlockedError(`${ticket.id} is blocked by ${describeBlockers(snapshot.blockers(ticket))}`);
        }

        if (snapshot.fullEdges(ticket).includes(to)) {
            throw new WipLimitError(`${ticket.id} can't start yet: board ${board.id} is at its limit of ${board.wipLimit} unfinished tickets`);
        }

        const hitl = board.status(to).hitl;
        const move = { type: 'move', from, to, author: options.author, comment: options.comment, ...(hitl === false ? {} : { hitl }) } as const;

        if (ticket.hold !== null && ! commit) {
            const { from: _from, owner, ...recorded } = options;

            return this.save(tx, snapshot, ticket, {
                changes: { pendingMove: { ...withoutUndefined(recorded), ...(owner ? { owner: true } : {}), to, at: new Date().toISOString() } },
                log: { type: 'pending-move', from, to, author: options.author, comment: options.comment },
            });
        }

        const saved = await this.save(tx, snapshot, ticket, {
            changes: {
                status: to,
                takenAt: options.take ? new Date().toISOString() : null,
                waitUntil: options.take ? null : minutesFromNow(options.delayMinutes ?? board.status(to).delayMinutes),
                assignees: options.assignees ?? [],
                visits: { ...ticket.visits, [to]: (ticket.visits[to] ?? 0) + 1 },
                ...(commit ? { hold: null, pendingMove: null } : {}),
            },
            log: commit ? [{ type: 'commit', by: holder(ticket), author: options.author, run: ticket.hold?.run }, { ...move, run: ticket.hold?.run }] : move,
        });

        // the owner decides here. They know when they moved it there themselves, now or as a recorded move
        if (board.status(to).hitl !== false && ! this.isOwner && ! options.owner) {
            await tx.outbox.add({
                key: `waiting:${ticket.id}:${to}:${saved.version}`,
                level: 'action',
                message: `${ticket.id} "${saved.title}" is waiting on you in ${board.status(to).label}`,
                ticket: ticket.id,
            }, saved.updatedAt);
        }

        if (! board.isEnd(from) && board.isEnd(to)) {
            await this.tellBlocked(tx, snapshot, saved, options.comment);
        }

        return saved;
    }

    /**
     * Completes the run's row, in the transaction of the commit or abort. The status is where the ticket is after
     * it. A hold from before runs were recorded has no run, and a run that has its end already keeps it.
     */
    private async endRun(tx: Tx, held: TicketMeta, saved: TicketMeta, outcome: RunOutcome, usage: RunUsage | undefined): Promise<void> {
        if (held.hold?.run !== undefined) {
            await tx.runs.end(held.hold.run, { at: saved.updatedAt, status: saved.status, outcome, usage });
        }
    }

    /** Leaves a note on the tickets this one was blocking. It also restarts their stale clock. */
    private async tellBlocked(tx: Tx, snapshot: Snapshot, finished: TicketMeta, comment?: string): Promise<void> {
        // finished tickets wait on nothing any more
        const blocked = snapshot.all().filter((ticket) => ! snapshot.isFinished(ticket) && ticket.blockedBy.some((blocker) => blocker.ticket === finished.id));

        for (const ticket of blocked) {
            await this.save(tx, snapshot, ticket, {
                log: { type: 'blocker-finished', ticket: finished.id, status: finished.status, comment },
            });
        }
    }

    private async checkBlocker(tx: Tx, snapshot: Snapshot, ticket: TicketMeta, id: string): Promise<void> {
        const blocker = snapshot.get(id) ?? (Board.all(this.config).some((board) => board.isTicketId(id)) ? await tx.ticket(id) : undefined);

        if (blocker === undefined) {
            throw new NotFoundError(`Ticket ${id} does not exist`);
        }

        if (snapshot.isFinished(blocker)) {
            throw new InvalidError(`${id} is already ${blocker.status}, so it can't block ${ticket.id}`);
        }

        // finished blockers count here too: if one is reopened, the loop would be real
        const seen = new Set<string>();
        const queue = [id];

        for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
            if (next === ticket.id) {
                throw new InvalidError(`${id} can't block ${ticket.id}, because it is waiting on ${ticket.id} itself`);
            }

            if (! seen.has(next)) {
                seen.add(next);
                queue.push(...(snapshot.get(next)?.blockedBy ?? []).flatMap((existing) => existing.ticket ?? []));
            }
        }
    }
}

type WritableOptions = {
    /** Only the dispatcher holding the ticket may do it. */
    holder?: boolean | undefined;
    ifVersion?: number | undefined;
};

function notArchived(ticket: TicketMeta): void {
    if (ticket.archivedAt !== null) {
        throw new InvalidError(`${ticket.id} is archived, so it can't be changed`);
    }
}

function article(role: Role): string {
    return role === 'agent' ? 'an' : 'a';
}

function holder(ticket: TicketMeta): string {
    if (ticket.hold === null) {
        throw new ConflictError(`${ticket.id} is not held`);
    }

    return ticket.hold.by;
}

/** True if the ticket has every one of these tags, with the same value. */
export function hasTags(ticket: TicketMeta, tags: Record<string, string>): boolean {
    return Object.entries(tags).every(([name, value]) => Object.hasOwn(ticket.tags, name) && ticket.tags[name] === value);
}

function withoutUndefined<T extends object>(value: T): T {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

/** Throws an InvalidError unless the name can be an attachment's. */
export function checkAttachmentName(name: string): void {
    if (! ATTACHMENT_NAME.test(name)) {
        throw new InvalidError(`"${name}" must be letters, digits, dots, dashes and underscores, with / between folders`);
    }

    if (Buffer.byteLength(name) > MAX_NAME || name.split('/').some((part) => Buffer.byteLength(part) > MAX_NAME_PART)) {
        throw new InvalidError(`"${name.slice(0, 40)}…" is too long: at most ${MAX_NAME_PART} bytes per folder or file name, and ${MAX_NAME} in all`);
    }
}
