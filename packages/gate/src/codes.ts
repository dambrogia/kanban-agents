import { createHash, randomInt, timingSafeEqual } from 'node:crypto';

/** 32 characters: digits and letters, without I, L, O and U, which are easy to misread. */
export const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** How many characters name a request, and how many are its secret. */
const ID_LENGTH = 3;
const SECRET_LENGTH = 4;

/** The base32 sha256 of a request's content, from which its ID is taken. */
export function contentHash(parts: string[]): string {
    const digest = createHash('sha256').update(parts.join('\0')).digest();
    let bits = 0;
    let value = 0;
    let out = '';

    for (const byte of digest) {
        value = (value << 8) | byte;
        bits += 8;

        while (bits >= 5) {
            out += ALPHABET[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }

    return out;
}

/**
 * The first 3 characters of the content hash, or the next 3 if those name another pending request, and so on.
 * It names the request and isn't secret. undefined if every one is taken, which doesn't happen in practice.
 */
export function requestId(hash: string, taken: (id: string) => boolean): string | undefined {
    for (let start = 0; start + ID_LENGTH <= hash.length; start += ID_LENGTH) {
        const id = hash.slice(start, start + ID_LENGTH);

        if (! taken(id)) {
            return id;
        }
    }

    return undefined;
}

/** 4 random characters: the only secret of a code. */
export function newSecret(): string {
    return Array.from({ length: SECRET_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
}

/** What is kept of a secret: its hash, with the ID, so the same secret on two requests doesn't look the same. */
export function hashSecret(id: string, secret: string): string {
    return createHash('sha256').update(`${id}-${secret}`).digest('hex');
}

export function secretMatches(id: string, secret: string, hash: string): boolean {
    const given = Buffer.from(hashSecret(id, secret), 'hex');
    const kept = Buffer.from(hash, 'hex');
    return given.length === kept.length && timingSafeEqual(given, kept);
}

/**
 * A code as a person types it: CM3-M9SK, cm3m9sk or "cm3 m9sk". O is read as 0, and I and L as 1. undefined if
 * it isn't a code.
 */
export function parseCode(input: string): { id: string; secret: string } | undefined {
    const clean = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');

    if (clean.length !== ID_LENGTH + SECRET_LENGTH || [...clean].some((char) => ! ALPHABET.includes(char))) {
        return undefined;
    }

    return { id: clean.slice(0, ID_LENGTH), secret: clean.slice(ID_LENGTH) };
}

export function isRequestId(input: string): boolean {
    return input.length === ID_LENGTH && [...input.toUpperCase()].every((char) => ALPHABET.includes(char));
}
