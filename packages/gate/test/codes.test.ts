import { describe, expect, it } from 'vitest';
import { ALPHABET, contentHash, hashSecret, newSecret, parseCode, requestId, secretMatches } from '#src/codes';

describe('codes', () => {
    it('uses 32 characters, without I, L, O and U', () => {
        expect(ALPHABET).toHaveLength(32);
        expect(ALPHABET).not.toMatch(/[ILOU]/);
    });

    it('hashes the same content to the same characters, and other content to others', () => {
        const hash = contentHash(['stage', 'user', 'script', 'echo hi\n']);

        expect(hash).toBe(contentHash(['stage', 'user', 'script', 'echo hi\n']));
        expect(hash).not.toBe(contentHash(['prod', 'user', 'script', 'echo hi\n']));
        expect(hash).not.toBe(contentHash(['stage', 'root', 'script', 'echo hi\n']));
        expect([...hash].every((char) => ALPHABET.includes(char))).toBe(true);
        // 256 bits, 5 to a character
        expect(hash).toHaveLength(51);
    });

    it('names a request by the first 3 characters, or the next 3 when those are taken', () => {
        const hash = 'ABCDEFGHJKMN';

        expect(requestId(hash, () => false)).toBe('ABC');
        expect(requestId(hash, (id) => id === 'ABC')).toBe('DEF');
        expect(requestId(hash, (id) => id !== 'KMN')).toBe('KMN');
        expect(requestId(hash, () => true)).toBeUndefined();
    });

    it('makes secrets of 4 characters from the alphabet', () => {
        for (let i = 0; i < 50; i++) {
            expect(newSecret()).toMatch(new RegExp(`^[${ALPHABET}]{4}$`));
        }
    });

    it('reads codes as people type them', () => {
        expect(parseCode('CM3-M9SK')).toEqual({ id: 'CM3', secret: 'M9SK' });
        expect(parseCode('cm3-m9sk')).toEqual({ id: 'CM3', secret: 'M9SK' });
        expect(parseCode('cm3m9sk')).toEqual({ id: 'CM3', secret: 'M9SK' });
        expect(parseCode('cm3 m9sk')).toEqual({ id: 'CM3', secret: 'M9SK' });
        // O is read as 0, and I and L as 1
        expect(parseCode('CO3-MISL')).toEqual({ id: 'C03', secret: 'M1S1' });
    });

    it('refuses what isn\'t a code', () => {
        expect(parseCode('CM3-M9SU')).toBeUndefined();
        expect(parseCode('CM3-M9S')).toBeUndefined();
        expect(parseCode('CM3-M9SKX')).toBeUndefined();
        expect(parseCode('')).toBeUndefined();
        expect(parseCode('CM3_M9SK')).toBeUndefined();
    });

    it('checks a secret against its hash, which is bound to the ID', () => {
        const hash = hashSecret('CM3', 'M9SK');

        expect(hash).not.toContain('M9SK');
        expect(secretMatches('CM3', 'M9SK', hash)).toBe(true);
        expect(secretMatches('CM3', 'M9SJ', hash)).toBe(false);
        expect(secretMatches('CM4', 'M9SK', hash)).toBe(false);
        expect(hashSecret('CM4', 'M9SK')).not.toBe(hash);
    });
});
