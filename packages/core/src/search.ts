import { InvalidError } from './errors.js';

/** One word or "phrase". Excluded ones must not be in the ticket. */
export type SearchTerm = { text: string; exclude: boolean };

export type SearchQuery = { terms: SearchTerm[] };

export type SearchOptions = {
    /** Board IDs. All boards when left out. */
    boards?: string[] | undefined;
    /** Archived tickets are found too, unless this is false. */
    archived?: boolean | undefined;
    limit: number;
};

export type SearchHit = {
    id: string;
    board: string;
    title: string;
    status: string;
    archived: boolean;
    /** Where it matched, with the matches in [brackets]. */
    snippet: string;
};

export type SearchResult = { total: number; hits: SearchHit[] };

/** Longer words aren't searched for: postgres doesn't index them, so the two stores would differ. */
const MAX_WORD = 200;

/**
 * Words, "phrases" and -excluded ones, all of which have to match. Parsed here, once, so each
 * database turns the same terms into its own syntax.
 */
export function parseSearch(input: string): SearchQuery {
    const terms: SearchTerm[] = [];
    const pattern = /(-?)(?:"([^"]*)"?|(\S+))/g;

    for (const match of input.matchAll(pattern)) {
        const text = (match[2] ?? match[3] ?? '').replace(/\s+/g, ' ').trim();

        if (text !== '' && text !== '-') {
            terms.push({ text, exclude: match[1] === '-' });
        }
    }

    const empty = terms.find((term) => ! /[\p{L}\p{N}]/u.test(term.text));
    const long = terms.flatMap((term) => term.text.match(/[\p{L}\p{N}\p{M}]+/gu) ?? []).find((word) => word.length > MAX_WORD);

    if (empty !== undefined) {
        throw new InvalidError(`"${empty.text}" has no letters or digits, so it can't be searched for`);
    }

    if (long !== undefined) {
        throw new InvalidError(`${long.slice(0, 20)}… is over ${MAX_WORD} characters, longer than any word search finds`);
    }

    if (! terms.some((term) => ! term.exclude)) {
        throw new InvalidError('Give at least one word or "phrase" to search for. -word only excludes');
    }

    return { terms };
}
