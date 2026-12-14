import { describe, expect, it } from 'vitest';
import { Board } from '#src/board';
import { validateConfig } from '#src/config';
import { NotFoundError } from '#src/errors';
import { exampleConfig } from './support.js';

const board = () => Board.find(validateConfig(exampleConfig()), 'development');

describe('board', () => {
    it('answers questions about statuses from the config', () => {
        const development = board();

        expect(development.columns().map((column) => column.id)).toEqual(['todo', 'active', 'review', 'complete']);
        expect(development.columnOf('in-progress').id).toBe('active');
        expect([development.isStart('ready'), development.isStart('done')]).toEqual([true, false]);
        expect([development.isEnd('ready'), development.isEnd('done')]).toEqual([false, true]);
        expect([development.canMove('ready', 'in-progress'), development.canMove('ready', 'done')]).toEqual([true, false]);
        expect(development.firstStatus().id).toBe('backlog');
    });

    it('rejects boards and statuses that are not in the config', () => {
        const config = validateConfig(exampleConfig());

        expect(() => Board.find(config, 'nope')).toThrow(NotFoundError);
        expect(() => board().status('constructor')).toThrow(NotFoundError);
        expect(() => board().canMove('ready', 'nope')).toThrow(NotFoundError);
    });

    it('finds a board by ID or prefix, and the board of a ticket', () => {
        const config = validateConfig(exampleConfig());

        expect(Board.find(config, 'DEV').id).toBe('development');
        expect(Board.ofTicket(config, 'DEV-12').id).toBe('development');
        expect(() => Board.ofTicket(config, 'DEV-0')).toThrow(NotFoundError);
        expect(() => Board.ofTicket(config, 'XYZ-1')).toThrow(NotFoundError);
    });
});
