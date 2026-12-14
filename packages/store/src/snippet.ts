import type { SearchTerm } from '@kanban-agents/core';

const WORD = /[\p{L}\p{N}]+/gu;

type Token = { start: number; end: number; word: string };

/**
 * A few words around the first match, with each matched word in [brackets]. Words are compared the way the
 * search index compares them: letters and digits only, ignoring case and accents. Reads the texts in order and
 * uses the first one with a match, or the start of the first text if none has one. Stops reading at the first
 * match, so attachments of many megabytes cost little.
 */
export function snippet(texts: string[], terms: SearchTerm[], words = 12): string {
    const wanted = terms
        .filter((term) => ! term.exclude)
        .map((term) => [...tokens(term.text)].map((token) => token.word))
        .filter((phrase) => phrase.length > 0);

    for (const text of texts) {
        const found = around(text, wanted, words);

        if (found !== undefined) {
            return found;
        }
    }

    const text = texts.find((candidate) => ! tokens(candidate).next().done) ?? '';
    const start = [...take(tokens(text), words + 1)];

    return render(text, start.slice(0, words), false, start.length > words, () => false);
}

/** The window around the first match in this text, or undefined if it has none. */
function around(text: string, wanted: string[][], words: number): string | undefined {
    const before = Math.floor(words / 3);
    const longest = Math.max(0, ...wanted.map((phrase) => phrase.length));
    /** The last tokens read, enough to hold a phrase and the words before it. */
    const recent: Token[] = [];
    let dropped = false;
    const reader = tokens(text);

    for (const token of reader) {
        recent.push(token);

        const match = wanted.find((phrase) => phrase.every((word, offset) => recent[recent.length - phrase.length + offset]?.word === word));

        if (match !== undefined) {
            const start = Math.max(0, recent.length - match.length - before);
            const window = [...recent.slice(start), ...take(reader, words - (recent.length - start))];
            const more = ! reader.next().done;

            return render(text, window, dropped || start > 0, more, (index) => isMatched(window, index, wanted));
        }

        if (recent.length > before + longest) {
            recent.shift();
            dropped = true;
        }
    }

    return undefined;
}

/** Whether the token at index is part of any phrase that matches in the window. */
function isMatched(window: Token[], index: number, wanted: string[][]): boolean {
    return wanted.some((phrase) => phrase.some((_, position) => {
        const start = index - position;
        return start >= 0 && phrase.every((word, offset) => window[start + offset]?.word === word);
    }));
}

function* tokens(text: string): Generator<Token> {
    for (const match of text.matchAll(WORD)) {
        yield { start: match.index, end: match.index + match[0].length, word: normalize(match[0]) };
    }
}

function* take<T>(items: Iterator<T>, count: number): Generator<T> {
    for (let taken = 0; taken < count; taken++) {
        const next = items.next();

        if (next.done) {
            return;
        }

        yield next.value;
    }
}

function normalize(word: string): string {
    return word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** The text from the first to the last token, on one line, with marked tokens in brackets. */
function render(text: string, window: Token[], cutStart: boolean, cutEnd: boolean, marked: (index: number) => boolean): string {
    if (window.length === 0) {
        return '';
    }

    let result = cutStart ? '…' : '';

    window.forEach((token, index) => {
        const word = text.slice(token.start, token.end);
        result += marked(index) ? `[${word}]` : word;

        if (index + 1 < window.length) {
            result += text.slice(token.end, window[index + 1]!.start);
        }
    });

    // the punctuation after the last word, such as a full stop, when the text ends there
    const tail = cutEnd ? '…' : text.slice(window.at(-1)!.end).trimEnd();

    return (result + tail).replace(/\s+/g, ' ');
}
