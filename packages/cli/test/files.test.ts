import * as fs from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileStructure } from '#src/service/file-structure';
import { withLock } from '#src/service/lock';
import { tempBoard } from './support/kanban.js';

describe('file structure', () => {
    it('builds the paths', () => {
        const files = new FileStructure('/k', 'md');
        const args = { board: 'b', column: 'c', status: 's', ticket: 'DEV-1' };

        expect(files.statusTicket(args)).toBe('/k/boards/b/columns/c/statuses/s/DEV-1');
        expect(files.content(files.ticket(args))).toBe('/k/boards/b/tickets/DEV-1/ticket.md');
        expect(files.archive({ ...args, updatedAt: '2026-01-02T23:59:59.000Z' })).toBe('/k/boards/b/archives/2026/01/02/DEV-1');
    });
});

describe('lock', () => {
    const lockFile = () => join(tempBoard().dir, 'locks', 'a.lock');

    it('is released afterwards, also on failure', () => {
        const file = lockFile();

        expect(withLock(file, () => fs.existsSync(file))).toBe(true);
        expect(() => withLock(file, () => { throw new Error('failed'); })).toThrow('failed');
        expect(fs.existsSync(file)).toBe(false);
    });

    it('times out while someone else holds it', () => {
        const file = lockFile();

        withLock(file, () => {
            expect(() => withLock(file, () => {}, { timeoutMs: 50 })).toThrow(/Timed out/);
            expect(fs.existsSync(file)).toBe(true);
        });
    });

    it('takes over a lock left by a crash', () => {
        const file = lockFile();
        const old = new Date(Date.now() - 60_000);
        withLock(file, () => {});
        fs.writeFileSync(file, 'crashed');
        fs.utimesSync(file, old, old);

        expect(withLock(file, () => 'ran')).toBe('ran');
        expect(fs.readdirSync(join(file, '..'))).toEqual([]);
    });
});
