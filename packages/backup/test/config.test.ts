import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { BackupConfigError, readBackupConfig } from '#src/index';

/** A HOME of its own, with ~/.config/kanban/backup.json if given. */
function home(saved?: unknown) {
    const dir = fs.mkdtempSync(join(tmpdir(), 'kanban-backup-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));

    if (saved !== undefined) {
        fs.mkdirSync(join(dir, '.config/kanban'), { recursive: true });
        fs.writeFileSync(join(dir, '.config/kanban/backup.json'), typeof saved === 'string' ? saved : JSON.stringify(saved));
    }

    return { dir, file: join(dir, '.config/kanban/backup.json') };
}

const refused = (run: () => unknown, message: RegExp) => {
    let caught: unknown;

    try {
        run();
    } catch (error) {
        caught = error;
    }

    expect(caught).toBeInstanceOf(BackupConfigError);
    expect((caught as BackupConfigError).code).toBe(4);
    expect((caught as Error).message).toMatch(message);
};

describe('readBackupConfig', () => {
    it('reads ~/.config/kanban/backup.json, with kanban as the default prefix', () => {
        const { dir } = home({ bucket: 'backups', endpoint: 'https://abc.r2.cloudflarestorage.com', region: 'auto', forcePathStyle: true, profile: 'r2' });

        expect(readBackupConfig({ env: { HOME: dir } })).toEqual({
            bucket: 'backups', prefix: 'kanban', endpoint: 'https://abc.r2.cloudflarestorage.com', region: 'auto', forcePathStyle: true, profile: 'r2',
        });
    });

    it('lets the environment win over the file, and the overrides over both', () => {
        const { dir } = home({ bucket: 'file', prefix: 'file', endpoint: 'https://file.example.com', region: 'file' });
        const env = { HOME: dir, KANBAN_BACKUP_BUCKET: 'env', KANBAN_BACKUP_PREFIX: 'env', KANBAN_BACKUP_ENDPOINT: 'https://env.example.com', KANBAN_BACKUP_REGION: 'env' };

        expect(readBackupConfig({ env })).toMatchObject({ bucket: 'env', prefix: 'env', endpoint: 'https://env.example.com', region: 'env' });
        expect(readBackupConfig({ env, overrides: { prefix: 'hourly' } })).toMatchObject({ bucket: 'env', prefix: 'hourly' });
    });

    it('needs no file when the environment names the bucket', () => {
        const { dir } = home();

        expect(readBackupConfig({ env: { HOME: dir, KANBAN_BACKUP_BUCKET: 'backups' } })).toEqual({ bucket: 'backups', prefix: 'kanban' });
    });

    it('reads the file named by --config or KANBAN_BACKUP_CONFIG, which must be there', () => {
        const { dir } = home({ bucket: 'default' });
        const named = join(dir, 'other.json');
        fs.writeFileSync(named, JSON.stringify({ bucket: 'named' }));

        expect(readBackupConfig({ file: named, env: { HOME: dir } }).bucket).toBe('named');
        expect(readBackupConfig({ env: { HOME: dir, KANBAN_BACKUP_CONFIG: named } }).bucket).toBe('named');
        refused(() => readBackupConfig({ file: join(dir, 'none.json'), env: { HOME: dir } }), /Can't read .*none\.json/);
        refused(() => readBackupConfig({ env: { HOME: dir, KANBAN_BACKUP_CONFIG: join(dir, 'none.json') } }), /Can't read .*none\.json/);
    });

    it('refuses a file that isn\'t a JSON object', () => {
        refused(() => readBackupConfig({ env: { HOME: home('{').dir } }), /Can't read/);
        refused(() => readBackupConfig({ env: { HOME: home(['bucket']).dir } }), /must be a JSON object/);
    });

    it('refuses keys it doesn\'t know, such as credentials, which go in the AWS environment', () => {
        refused(() => readBackupConfig({ env: { HOME: home({ bucket: 'b', accessKeyId: 'AKIA', secretAccessKey: 'x' }).dir } }), /accessKeyId, secretAccessKey.*Credentials go in the AWS environment/);
    });

    it('refuses a config without a bucket', () => {
        refused(() => readBackupConfig({ env: { HOME: home({ prefix: 'hourly' }).dir } }), /No bucket for backups/);
    });

    it('refuses empty strings, a forcePathStyle that isn\'t true or false, and an endpoint with a path', () => {
        refused(() => readBackupConfig({ env: { HOME: home({ bucket: '' }).dir } }), /bucket must be a string that isn't empty/);
        refused(() => readBackupConfig({ env: { HOME: home({ bucket: 'b', region: '' }).dir } }), /region must be/);
        refused(() => readBackupConfig({ env: { HOME: home({ bucket: 'b', kmsKeyId: 3 }).dir } }), /kmsKeyId must be/);
        refused(() => readBackupConfig({ env: { HOME: home({ bucket: 'b', forcePathStyle: 'yes' }).dir } }), /forcePathStyle must be true or false/);
        refused(() => readBackupConfig({ env: { HOME: home({ bucket: 'b', endpoint: 'https://abc.r2.cloudflarestorage.com/backups' }).dir } }), /endpoint must be a URL without a path/);
        refused(() => readBackupConfig({ env: { HOME: home({ bucket: 'b', endpoint: 'abc.r2.cloudflarestorage.com' }).dir } }), /endpoint must be a URL/);

        // a trailing slash is no path
        expect(readBackupConfig({ env: { HOME: home({ bucket: 'b', endpoint: 'https://abc.r2.cloudflarestorage.com/' }).dir } }).endpoint).toBe('https://abc.r2.cloudflarestorage.com/');
    });

    it('trims slashes off the prefix, and refuses one that isn\'t a folder', () => {
        const { dir } = home({ bucket: 'b' });

        expect(readBackupConfig({ env: { HOME: dir }, overrides: { prefix: '/backups/hourly/' } }).prefix).toBe('backups/hourly');

        for (const prefix of ['/', 'a//b', '../up', 'a/./b']) {
            refused(() => readBackupConfig({ env: { HOME: dir }, overrides: { prefix } }), /prefix must be a folder in the bucket/);
        }

        refused(() => readBackupConfig({ env: { HOME: dir }, overrides: { prefix: '' } }), /prefix must be a string/);
    });
});
