import * as fs from 'node:fs';
import type { Board } from '#src/service/board';
import { childFiles, ignoreMissing, writeAtomic } from '#src/service/file-structure';
import { withLock } from '#src/service/lock';
import type { Ticket } from '#src/service/ticket';

/**
 * The index has a line like "DEV-12,|login|auth|" for every ticket with keywords, archived
 * or not. It is split up by ticket number, so a change only rewrites one small file.
 * Searching reads all of them, which takes less than a second for millions of tickets.
 */
export const PARTITION_SIZE = 25_000;

export type SearchResult = { total: number; tickets: Ticket[] };
export type Term = { term: string; tickets: number };

/** Writes the keywords of one ticket to the index. */
export function indexTicket(ticket: Ticket): void {
    changePartition(ticket.board, partitionOf(ticket.number), (lines) => {
        lines.delete(ticket.id);

        if (ticket.meta.keywords.length > 0) {
            lines.set(ticket.id, toLine(ticket));
        }

        return lines;
    });
}

/** Tickets with any of the keywords, newest first. Only loads as many as asked for. */
export function search(board: Board, keywords: string[], count: number): SearchResult {
    const numbers = new Set<number>();

    for (const contents of readPartitions(board)) {
        for (const keyword of keywords) {
            const needle = `|${keyword}|`;

            for (let at = contents.indexOf(needle); at !== -1; at = contents.indexOf(needle, at + 1)) {
                const start = contents.lastIndexOf('\n', at) + 1;
                numbers.add(Number(contents.slice(start + board.prefix.length + 1, contents.indexOf(',', start))));
            }
        }
    }

    const tickets = [...numbers]
        .sort((a, b) => b - a)
        .slice(0, count)
        .map((number) => board.findTicket(`${board.prefix}-${number}`))
        .filter((ticket) => ticket !== undefined);

    return { total: numbers.size, tickets };
}

/** The keywords in use, most used first. */
export function terms(boards: Board[], containing = ''): Term[] {
    const counts = new Map<string, number>();

    for (const board of boards) {
        for (const contents of readPartitions(board)) {
            for (const line of contents.split('\n')) {
                for (const term of line.slice(line.indexOf(',') + 1).split('|')) {
                    if (term !== '' && term.includes(containing)) {
                        counts.set(term, (counts.get(term) ?? 0) + 1);
                    }
                }
            }
        }
    }

    return [...counts]
        .map(([term, tickets]) => ({ term, tickets }))
        .sort((a, b) => b.tickets - a.tickets || (a.term < b.term ? -1 : 1));
}

/**
 * Builds the index of a board again from every ticket. Agents can keep working: lines that
 * change in the meantime are newer than what was read here, so those are kept.
 * Returns how many tickets have keywords.
 */
export function buildIndex(board: Board, onProgress: (done: number, total: number) => void = () => {}): number {
    // read before the tickets are listed, so one that is created in between counts as changed
    const before = new Map(partitionsOf(board).map((partition) => [partition, readLines(board, partition)]));
    const paths = board.ticketPaths();
    const tickets = new Map<number, typeof paths>();
    let done = 0;
    let indexed = 0;

    for (const [id, path] of paths) {
        const partition = partitionOf(numberOf(id));
        const group = tickets.get(partition) ?? [];

        group.push([id, path]);
        tickets.set(partition, group);
    }

    for (const partition of new Set([...before.keys(), ...tickets.keys()])) {
        const built = new Map<string, string>();

        for (const [id, path] of tickets.get(partition) ?? []) {
            // it can have been archived since it was listed
            const ticket = board.ticketAt(path) ?? board.findTicket(id);

            if (ticket !== undefined && ticket.meta.keywords.length > 0) {
                built.set(id, toLine(ticket));
            }
            done++;
        }

        // not locked until here, because reading this many tickets can outlast a lock
        changePartition(board, partition, (now) => {
            const old = before.get(partition) ?? new Map<string, string>();

            for (const id of new Set([...old.keys(), ...now.keys()])) {
                const line = now.get(id);

                if (line === old.get(id)) {
                    continue;
                }

                if (line === undefined) {
                    built.delete(id);
                } else {
                    built.set(id, line);
                }
            }

            return built;
        });

        indexed += built.size;
        onProgress(done, paths.length);
    }

    return indexed;
}

function changePartition(board: Board, partition: number, change: (lines: Map<string, string>) => Map<string, string>): void {
    const file = board.files.searchPartition({ prefix: board.prefix, partition });

    withLock(board.files.searchLock({ prefix: board.prefix, partition }), () => {
        const lines = change(readLines(board, partition));

        fs.mkdirSync(board.files.search(), { recursive: true });
        writeAtomic(file, [...lines.values()].map((line) => `${line}\n`).join(''));
    });
}

function toLine(ticket: Ticket): string {
    return `${ticket.id},|${ticket.meta.keywords.join('|')}|`;
}

/** The lines of one file, by ticket ID. */
function readLines(board: Board, partition: number): Map<string, string> {
    const file = board.files.searchPartition({ prefix: board.prefix, partition });
    const lines = (ignoreMissing(() => fs.readFileSync(file, 'utf8')) ?? '').split('\n');

    return new Map(lines.filter((line) => line !== '').map((line) => [line.slice(0, line.indexOf(',')), line]));
}

function* readPartitions(board: Board): Generator<string> {
    for (const partition of partitionsOf(board)) {
        yield fs.readFileSync(board.files.searchPartition({ prefix: board.prefix, partition }), 'utf8');
    }
}

function partitionsOf(board: Board): number[] {
    const name = new RegExp(`^tickets-${board.prefix}-(\\d+)\\.csv$`);

    return childFiles(board.files.search()).flatMap((file) => {
        const match = name.exec(file);
        return match ? [Number(match[1])] : [];
    });
}

function partitionOf(number: number): number {
    return Math.ceil(number / PARTITION_SIZE);
}

function numberOf(id: string): number {
    return Number(id.slice(id.lastIndexOf('-') + 1));
}
