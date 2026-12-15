import { describe, expect, it } from 'vitest';
import { pushStream } from '../src/archive.js';

const MB = 1024 * 1024;

/** Lets the writer run as far as it will without the reader. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('the stream an export is written to', () => {
    it('holds at most 4 MB the reader hasn\'t taken, and the writer waits until it does', async () => {
        let written = 0;
        let finished = false;
        const stream = pushStream(async (write) => {
            for (let i = 0; i < 64; i += 1) {
                await write(new Uint8Array(MB));
                written += MB;
            }

            finished = true;
        });

        // nobody reads: the writer stops once 4 MB wait
        await settle();
        expect(written).toBeLessThanOrEqual(4 * MB);
        expect(written).toBeGreaterThan(0);

        // each slice the reader takes lets about one more in, never past 4 MB waiting
        const reader = stream.getReader();
        let read = 0;

        for (let i = 0; i < 8; i += 1) {
            read += (await reader.read()).value!.length;
            await settle();
            expect(written - read).toBeLessThanOrEqual(4 * MB);
        }

        expect(finished).toBe(false);

        // read to the end: all 64 MB come through
        for (;;) {
            const next = await reader.read();

            if (next.done) {
                break;
            }

            read += next.value.length;
        }

        expect(read).toBe(64 * MB);
        expect(finished).toBe(true);
    });

    it('ends the writer when the reader goes away', async () => {
        let failure: unknown;
        let written = 0;
        const stream = pushStream(async (write) => {
            try {
                for (;;) {
                    await write(new Uint8Array(MB));
                    written += 1;
                }
            } catch (error) {
                failure = error;
                throw error;
            }
        });

        const reader = stream.getReader();
        await reader.read();
        await settle();
        await reader.cancel();
        await settle();

        expect(failure).toBeInstanceOf(Error);
        expect(written).toBeLessThanOrEqual(6);
    });
});
