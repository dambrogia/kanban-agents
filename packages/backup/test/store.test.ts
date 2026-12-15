import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { S3Store, s3Client, type BackupConfig } from '#src/index';
import { fakeS3 } from './fake-s3.js';

const text = async (stream: Readable) => {
    const chunks: Buffer[] = [];

    for await (const chunk of stream) {
        chunks.push(chunk as Buffer);
    }

    return Buffer.concat(chunks).toString('utf8');
};

beforeEach(() => {
    // the SDK's usual chain: never the machine's own credentials
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'test-key');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test-secret');
    vi.stubEnv('AWS_PROFILE', undefined);
    vi.stubEnv('AWS_REGION', undefined);
    vi.stubEnv('AWS_DEFAULT_REGION', undefined);
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe('s3Client', () => {
    it('uses region auto with an endpoint, as R2 documents, and only the checksums S3 requires', async () => {
        const client = s3Client({ bucket: 'b', prefix: 'kanban', endpoint: 'https://abc.r2.cloudflarestorage.com' });

        expect(await client.config.region()).toBe('auto');
        expect(await client.config.requestChecksumCalculation()).toBe('WHEN_REQUIRED');
        expect(await client.config.responseChecksumValidation()).toBe('WHEN_REQUIRED');
        expect((await client.config.endpoint!()).hostname).toBe('abc.r2.cloudflarestorage.com');
        expect(client.config.forcePathStyle).toBe(false);
    });

    it('takes the region, path style and profile it is given', async () => {
        const client = s3Client({ bucket: 'b', prefix: 'kanban', endpoint: 'https://s3.example.com', region: 'eu-west-1', forcePathStyle: true, profile: 'backups' });

        expect(await client.config.region()).toBe('eu-west-1');
        expect(client.config.forcePathStyle).toBe(true);
        expect(client.config.profile).toBe('backups');
    });

    it('leaves the region to the AWS environment without an endpoint', async () => {
        vi.stubEnv('AWS_REGION', 'us-west-2');
        const client = s3Client({ bucket: 'b', prefix: 'kanban' });

        expect(await client.config.region()).toBe('us-west-2');
        expect(await client.config.requestChecksumCalculation()).toBe('WHEN_REQUIRED');
    });
});

describe('S3Store', () => {
    async function setup(config: Partial<BackupConfig> = {}) {
        const s3 = await fakeS3({ pageSize: 2 });
        onTestFinished(() => s3.close());
        const store = new S3Store({ bucket: 'backups', prefix: 'kanban', endpoint: s3.endpoint, forcePathStyle: true, ...config });
        return { s3, store };
    }

    it('puts an object in the bucket, as gzip, and gets it back', async () => {
        const { s3, store } = await setup();

        expect(await store.put('hourly/one.tar.gz', Readable.from([Buffer.from('hello '), Buffer.from('there')]))).toEqual({ bytes: 11 });

        const stored = s3.objects.get('backups/hourly/one.tar.gz')!;
        expect(stored.body.toString()).toBe('hello there');
        expect(stored.headers['content-type']).toBe('application/gzip');
        expect(stored.headers['x-amz-server-side-encryption']).toBeUndefined();
        expect(await text(await store.get('hourly/one.tar.gz'))).toBe('hello there');
    });

    it('asks for SSE-KMS with the key, when the config names one', async () => {
        const { s3, store } = await setup({ kmsKeyId: 'arn:aws:kms:us-east-1:111122223333:key/test' });

        await store.put('hourly/one.tar.gz', Readable.from([Buffer.from('x')]));

        const { headers } = s3.objects.get('backups/hourly/one.tar.gz')!;
        expect(headers['x-amz-server-side-encryption']).toBe('aws:kms');
        expect(headers['x-amz-server-side-encryption-aws-kms-key-id']).toBe('arn:aws:kms:us-east-1:111122223333:key/test');
    });

    it('lists every object under the prefix, across pages', async () => {
        const { s3, store } = await setup();

        for (const key of ['hourly/a', 'hourly/b', 'hourly/c', 'hourly/d', 'hourly/e', 'daily/a']) {
            await store.put(key, Readable.from([Buffer.from(key)]));
        }

        const listed = await store.list('hourly/');

        expect(listed.map((found) => found.key)).toEqual(['hourly/a', 'hourly/b', 'hourly/c', 'hourly/d', 'hourly/e']);
        expect(listed[0]).toMatchObject({ bytes: 8, modifiedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
        // three pages of two
        expect(s3.requests.filter((request) => request.query.get('list-type') === '2')).toHaveLength(3);
    });

    it('deletes an object', async () => {
        const { s3, store } = await setup();
        await store.put('hourly/a', Readable.from([Buffer.from('a')]));

        await store.delete('hourly/a');

        expect(s3.objects.size).toBe(0);
    });

    it('counts the bytes it sent, as the object stored has them', async () => {
        const { s3, store } = await setup();
        const chunks = Array.from({ length: 20 }, (_, index) => Buffer.alloc(1000 + index, index));

        const { bytes } = await store.put('hourly/counted', Readable.from(chunks));

        expect(bytes).toBe(chunks.reduce((total, chunk) => total + chunk.length, 0));
        expect(s3.objects.get('backups/hourly/counted')!.body.length).toBe(bytes);
    });

    it('stores nothing when the stream fails', async () => {
        const { s3, store } = await setup();
        const failing = Readable.from((async function* () {
            yield Buffer.from('part');
            throw new Error('the export broke');
        })());

        await expect(store.put('hourly/a', failing)).rejects.toThrow(/the export broke/);

        expect(s3.objects.size).toBe(0);
    });
});
