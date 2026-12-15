import { describe, expect, it } from 'vitest';
import { InvalidError } from '#src/errors';
import { parseSearch } from '#src/search';

describe('search query', () => {
    it('has words, "phrases" and -excluded ones', () => {
        expect(parseSearch('login "single  sign on" -saml -"old flow"').terms).toEqual([
            { text: 'login', exclude: false },
            { text: 'single sign on', exclude: false },
            { text: 'saml', exclude: true },
            { text: 'old flow', exclude: true },
        ]);
    });

    it('closes a phrase that has no closing quote', () => {
        expect(parseSearch('"half open').terms).toEqual([{ text: 'half open', exclude: false }]);
    });

    it('needs something to find, not only things to exclude', () => {
        expect(() => parseSearch('')).toThrow(InvalidError);
        expect(() => parseSearch('-saml')).toThrow(/at least one word/);
        expect(() => parseSearch('"" -')).toThrow(InvalidError);
    });

    it('refuses terms without letters or digits, which would never match', () => {
        expect(() => parseSearch('!!!')).toThrow(/no letters or digits/);
        expect(() => parseSearch('login -"..."')).toThrow(InvalidError);
        expect(parseSearch('c++ "v2.1"').terms).toEqual([{ text: 'c++', exclude: false }, { text: 'v2.1', exclude: false }]);
    });

    it('refuses a word over 200 letters or digits, which no store would find', () => {
        const long = 'a'.repeat(201);

        expect(() => parseSearch(long)).toThrow(InvalidError);
        expect(() => parseSearch(`login -${long}`)).toThrow(/over 200 characters/);
        expect(() => parseSearch(`"single ${long} sign"`)).toThrow(InvalidError);
        expect(parseSearch('a'.repeat(200)).terms).toEqual([{ text: 'a'.repeat(200), exclude: false }]);
        // words are counted one by one, not the whole phrase
        expect(parseSearch(`"${'a'.repeat(150)} ${'b'.repeat(150)}"`).terms).toHaveLength(1);
    });
});
