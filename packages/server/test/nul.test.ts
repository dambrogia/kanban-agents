import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { NUL_PATHS, server, serveUntilExit } from './support.js';

describe('a NUL in the URL', () => {
    it('is refused with 400 before any store is asked', async () => {
        const { server: started, call } = await server();

        await call(started.human, 'POST', '/tickets', { board: 'DEV', title: 'Fix login', priority: 2 });

        for (const path of NUL_PATHS) {
            const reply = await call(started.human, 'GET', path);
            expect(reply, path).toMatchObject({ status: 400, body: { error: 'InvalidError', code: 1 } });
        }

        const deleted = await call(started.human, 'DELETE', '/tickets/DEV-1/attachments/a%00b');
        expect(deleted).toMatchObject({ status: 400, body: { error: 'InvalidError', code: 1 } });
    });
});

describe('kanban-server serve', () => {
    it('ends with code 1 when the sqlite file can\'t be opened, without listening', { timeout: 30_000 }, async () => {
        // its folder would have to be inside a file
        const file = join(fs.mkdtempSync(join(tmpdir(), 'kanban-serve-')), 'file');
        fs.writeFileSync(file, '');
        onTestFinished(() => fs.rmSync(dirname(file), { recursive: true, force: true }));
        const { code, stderr } = await serveUntilExit({ ...process.env, KANBAN_DB_URL: `sqlite:${join(file, 'kanban.db')}` });

        expect(code).toBe(1);
        expect(stderr).toContain("the database can't be used");
        expect(stderr).not.toContain('listening on');
    });
});
