import { describe, expect, it } from 'vitest';
import { parseSearch } from '@kanban-agents/core';
import { snippet } from '../src/snippet.js';

const terms = (query: string) => parseSearch(query).terms;

describe('snippet', () => {
    it('shows the words around the first match, with each match in brackets', () => {
        const text = 'one two three four five six seven eight nine ten eleven twelve thirteen login fourteen fifteen';

        expect(snippet([text], terms('login'), 6)).toBe('…twelve thirteen [login] fourteen fifteen');
        expect(snippet(['Login fails. Users cannot log in.'], terms('login'))).toBe('[Login] fails. Users cannot log in.');
    });

    it('matches phrases as a whole, and ignores case, accents and excluded words', () => {
        expect(snippet(['the single sign on page, and sign up'], terms('"sign on" -page'))).toBe('the single [sign] [on] page, and sign up');
        expect(snippet(['Résumé upload'], terms('resume'))).toBe('[Résumé] upload');
    });

    it('takes the first text with a match, or the start of the first one', () => {
        expect(snippet(['Title', 'the body has login'], terms('login'))).toBe('the body has [login]');
        expect(snippet(['Title here', 'body'], terms('missing'))).toBe('Title here');
        expect(snippet(['', ''], terms('missing'))).toBe('');
    });

    it('keeps it on one line', () => {
        expect(snippet(['first line\n\nlogin\tthere'], terms('login'))).toBe('first line [login] there');
    });

    it('stops at the first match in a long text', () => {
        const text = `${'filler '.repeat(500_000)}login and login again ${'filler '.repeat(500_000)}`;

        expect(snippet([text], terms('login'), 6)).toBe('…filler filler [login] and [login] again…');
    });
});

