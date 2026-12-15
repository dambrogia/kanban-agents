import { describe, expect, it } from 'vitest';
import { ForbiddenError } from '#src/errors';
import { checkBoard } from '#src/kanban';

describe('checkBoard', () => {
    it('limits a dispatcher with boards to those boards', () => {
        const dispatcher = { name: 'dispatch-dev', role: 'dispatcher' as const, boards: ['WEB', 'API'] };

        expect(() => checkBoard(dispatcher, 'WEB', 'pop tickets')).not.toThrow();
        expect(() => checkBoard(dispatcher, 'OPS', 'pop tickets')).toThrow(ForbiddenError);
        expect(() => checkBoard(dispatcher, 'OPS', 'pop tickets')).toThrow("dispatch-dev works on WEB, API, so it can't pop tickets on OPS");
    });

    it('limits an agent with boards, from its dispatcher, to those boards', () => {
        const agent = { name: 'builder (WEB-3 r1)', role: 'agent' as const, boards: ['WEB'] };

        expect(() => checkBoard(agent, 'WEB', 'create tickets')).not.toThrow();
        expect(() => checkBoard(agent, 'OPS', 'create tickets')).toThrow("builder (WEB-3 r1) works on WEB, so it can't create tickets on OPS");
    });

    it('leaves a dispatcher or agent without boards, the owner and a trusted caller alone', () => {
        for (const actor of [
            { name: 'dispatch-all', role: 'dispatcher' as const, boards: null },
            { name: 'dispatch-old', role: 'dispatcher' as const },
            { name: 'builder', role: 'agent' as const, boards: null },
            { name: 'builder-old', role: 'agent' as const },
            { name: 'human', role: 'human' as const, boards: ['WEB'] },
            undefined,
        ]) {
            expect(() => checkBoard(actor, 'OPS', 'pop tickets')).not.toThrow();
        }
    });
});
