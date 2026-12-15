import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Where backups go: an S3 bucket, or a bucket on an S3-compatible service such as Cloudflare R2. */
export type BackupConfig = {
    bucket: string;
    /** The folder in the bucket, such as hourly or daily, each with its own lifecycle rule. Default kanban. */
    prefix: string;
    /** For R2 and other S3-compatible services: https://<account ID>.r2.cloudflarestorage.com. Left out for S3. */
    endpoint?: string | undefined;
    /** auto for R2. For S3, the bucket's region, or AWS_REGION when left out. */
    region?: string | undefined;
    /** Bucket in the path rather than the host name, for services that need it. */
    forcePathStyle?: boolean | undefined;
    /** A profile in ~/.aws/credentials and ~/.aws/config. Otherwise the usual chain: AWS_ACCESS_KEY_ID, AWS_PROFILE, a role. */
    profile?: string | undefined;
    /** S3 only: encrypt with this KMS key, rather than the bucket's default encryption. */
    kmsKeyId?: string | undefined;
};

export class BackupConfigError extends Error {
    override name = 'BackupConfigError';
    /** The kanban CLI's exit code for a config that is wrong or missing. */
    readonly code = 4;
}

const KEYS = ['bucket', 'prefix', 'endpoint', 'region', 'forcePathStyle', 'profile', 'kmsKeyId'] as const;

/**
 * The file (--config, then KANBAN_BACKUP_CONFIG, then ~/.config/kanban/backup.json if there is one), then
 * KANBAN_BACKUP_BUCKET, KANBAN_BACKUP_PREFIX, KANBAN_BACKUP_ENDPOINT and KANBAN_BACKUP_REGION, then the overrides,
 * each winning over the one before. Credentials never go here.
 */
export function readBackupConfig({ file, env = process.env, overrides = {} }: {
    file?: string | undefined;
    env?: NodeJS.ProcessEnv;
    overrides?: Partial<BackupConfig>;
} = {}): BackupConfig {
    const path = file ?? env.KANBAN_BACKUP_CONFIG ?? join(env.HOME ?? homedir(), '.config/kanban/backup.json');
    let saved: Record<string, unknown> = {};

    try {
        saved = JSON.parse(fs.readFileSync(path, 'utf8'));
    } catch (error) {
        const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';

        // the default file is optional, one that was named is not
        if (! missing || file !== undefined || env.KANBAN_BACKUP_CONFIG !== undefined) {
            throw new BackupConfigError(`Can't read ${path}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) {
        throw new BackupConfigError(`${path} must be a JSON object`);
    }

    const unknown = Object.keys(saved).filter((key) => ! (KEYS as readonly string[]).includes(key));

    if (unknown.length > 0) {
        throw new BackupConfigError(`${path} has ${unknown.join(', ')}, which a backup config doesn't. It takes ${KEYS.join(', ')}. Credentials go in the AWS environment or a profile`);
    }

    const fromEnv = {
        bucket: env.KANBAN_BACKUP_BUCKET,
        prefix: env.KANBAN_BACKUP_PREFIX,
        endpoint: env.KANBAN_BACKUP_ENDPOINT,
        region: env.KANBAN_BACKUP_REGION,
    };
    const merged = { ...saved, ...defined(fromEnv), ...defined(overrides) } as Record<string, unknown>;

    for (const key of ['bucket', 'prefix', 'endpoint', 'region', 'profile', 'kmsKeyId'] as const) {
        if (merged[key] !== undefined && (typeof merged[key] !== 'string' || merged[key] === '')) {
            throw new BackupConfigError(`The backup's ${key} must be a string that isn't empty`);
        }
    }

    if (merged.forcePathStyle !== undefined && typeof merged.forcePathStyle !== 'boolean') {
        throw new BackupConfigError('The backup\'s forcePathStyle must be true or false');
    }

    if (merged.bucket === undefined) {
        throw new BackupConfigError(`No bucket for backups: set "bucket" in ${path}, or KANBAN_BACKUP_BUCKET`);
    }

    if (merged.endpoint !== undefined && ! /^https?:\/\/[^/\s]+\/?$/.test(merged.endpoint as string)) {
        throw new BackupConfigError(`The backup's endpoint must be a URL without a path, such as https://<account ID>.r2.cloudflarestorage.com, not ${String(merged.endpoint)}`);
    }

    const prefix = ((merged.prefix as string | undefined) ?? 'kanban').replace(/^\/+|\/+$/g, '');

    if (prefix === '' || prefix.split('/').some((part) => part === '' || part === '.' || part === '..')) {
        throw new BackupConfigError(`The backup's prefix must be a folder in the bucket, such as hourly, not ${String(merged.prefix)}`);
    }

    return { ...(merged as BackupConfig), prefix };
}

function defined<T extends object>(value: T): Partial<T> {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Partial<T>;
}
