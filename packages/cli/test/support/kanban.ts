import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { Board } from '#src/service/board';
import { config } from '#src/service/config';

export const exampleConfig = () => JSON.parse(
    fs.readFileSync(new URL('../../src/example.config.json', import.meta.url), 'utf8')
);

/** A board in a temp folder, using the example config. KANBAN_TEST_DIR tests another filesystem. */
export function tempBoard(): { board: Board; configFile: string; dir: string } {
    const dir = fs.mkdtempSync(join(process.env.KANBAN_TEST_DIR ?? tmpdir(), 'kanban-test-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));

    const configFile = join(dir, 'kanban.config.json');
    fs.writeFileSync(configFile, JSON.stringify(exampleConfig()));

    return { board: new Board('development', config(configFile)), configFile, dir };
}

/** Every status folder that holds a link to the ticket. */
export function linkedIn(board: Board, id: string): string[] {
    return board.statuses()
        .filter((status) => fs.existsSync(status.path) && fs.readdirSync(status.path).includes(id))
        .map((status) => status.id);
}
