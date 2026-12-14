import { readFileSync } from 'node:fs';
import { InvalidArgumentError } from '@commander-js/extra-typings';
/** Tag names and values. No separators, so name:value can't be misread. */
const TAG_PART = /^[A-Za-z0-9_-]+$/;

/** An empty value gives an empty list, which clears the field. */
export function csv(value: string): string[] {
    return value.split(',').map((item) => item.trim()).filter((item) => item !== '');
}

export function positiveInt(value: string): number {
    if (! /^[1-9]\d*$/.test(value)) {
        throw new InvalidArgumentError('Must be a whole number, 1 or higher.');
    }

    return Number(value);
}

export function wholeNumber(value: string): number {
    if (! /^\d+$/.test(value)) {
        throw new InvalidArgumentError('Must be a whole number, 0 or higher.');
    }

    return Number(value);
}

/** Stdin has to be asked for with "-": waiting on it by default would hang agents that leave it open. */
export function readContent(file: string | undefined): string | undefined {
    return file === undefined ? undefined : readFileSync(file === '-' ? 0 : file, 'utf8');
}

export function readBytes(file: string): Uint8Array {
    return new Uint8Array(readFileSync(file === '-' ? 0 : file));
}

/** A tag name or value on its own. */
export function tagPart(value: string): string {
    if (! TAG_PART.test(value)) {
        throw new InvalidArgumentError('Must be letters, digits, dashes and underscores.');
    }

    return value;
}

/** name:value pairs separated by commas. The option can be repeated. */
export function tags(value: string, previous: Record<string, string> = {}): Record<string, string> {
    const result = { ...previous };

    for (const pair of csv(value)) {
        const [name, tagValue, ...rest] = pair.split(':');

        if (rest.length > 0 || ! TAG_PART.test(name ?? '') || ! TAG_PART.test(tagValue ?? '')) {
            throw new InvalidArgumentError(`"${pair}" must be name:value, each with only letters, digits, dashes and underscores.`);
        }

        if (Object.hasOwn(result, name!)) {
            throw new InvalidArgumentError(`The tag ${name} is given twice.`);
        }

        result[name!] = tagValue!;
    }

    return result;
}
