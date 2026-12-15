import { pipeline, Transform, type Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, S3Client, type S3ClientConfig } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import type { BackupConfig } from './config.js';

export type StoredObject = { key: string; bytes: number; modifiedAt: string };

/** Where the backups are kept: an S3 bucket, or one in memory for tests. */
export interface ObjectStore {
    /** Writes the object from a stream, all of it or none: a stream that fails leaves nothing behind. */
    put(key: string, body: Readable): Promise<{ bytes: number }>;
    /** Every object under the prefix. */
    list(prefix: string): Promise<StoredObject[]>;
    get(key: string): Promise<Readable>;
    delete(key: string): Promise<void>;
}

/**
 * The S3 client for the config. Checksums are only sent and checked where S3 requires them, which every
 * S3-compatible service takes: R2 refuses some of the ones the SDK adds by default.
 */
export function s3Client(config: BackupConfig): S3Client {
    const options: S3ClientConfig = {
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
        ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
        // R2 takes any region, and auto is what it documents
        ...(config.region !== undefined ? { region: config.region } : config.endpoint !== undefined ? { region: 'auto' } : {}),
        ...(config.forcePathStyle === undefined ? {} : { forcePathStyle: config.forcePathStyle }),
        ...(config.profile === undefined ? {} : { profile: config.profile }),
    };

    return new S3Client(options);
}

export class S3Store implements ObjectStore {
    constructor(private readonly config: BackupConfig, private readonly client: S3Client = s3Client(config)) {}

    async put(key: string, body: Readable): Promise<{ bytes: number }> {
        let bytes = 0;
        // counted on the way, whichever way the upload reads it; pipeline passes on a failure of the body
        const counted = pipeline(body, new Transform({
            transform(chunk: Buffer, _encoding, done) {
                bytes += chunk.length;
                done(null, chunk);
            },
        }), () => {});

        // a multipart upload in parts of 8 MB, aborted if the stream fails, so no part is left behind
        await new Upload({
            client: this.client,
            params: {
                Bucket: this.config.bucket,
                Key: key,
                Body: counted,
                ContentType: 'application/gzip',
                ...(this.config.kmsKeyId === undefined ? {} : { ServerSideEncryption: 'aws:kms', SSEKMSKeyId: this.config.kmsKeyId }),
            },
            partSize: 8 * 1024 * 1024,
            queueSize: 2,
            leavePartsOnError: false,
        }).done();

        return { bytes };
    }

    async list(prefix: string): Promise<StoredObject[]> {
        const objects: StoredObject[] = [];
        let token: string | undefined;

        do {
            const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.config.bucket, Prefix: prefix, ContinuationToken: token }));

            for (const found of page.Contents ?? []) {
                objects.push({ key: found.Key!, bytes: found.Size ?? 0, modifiedAt: found.LastModified?.toISOString() ?? '' });
            }

            token = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (token !== undefined);

        return objects;
    }

    async get(key: string): Promise<Readable> {
        const found = await this.client.send(new GetObjectCommand({ Bucket: this.config.bucket, Key: key }));
        return found.Body as Readable;
    }

    async delete(key: string): Promise<void> {
        await this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: key }));
    }
}
