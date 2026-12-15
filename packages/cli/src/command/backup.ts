import { Command } from '@commander-js/extra-typings';
import { withClient } from '#src/command/hooks';
import { printJson } from '#src/command/output';

type Options = { config?: string | undefined; prefix?: string | undefined };

/** Only loaded for backup commands, so the others don't load the AWS SDK. */
async function backups({ config, prefix }: Options) {
    const { Backups, readBackupConfig } = await import('@kanban-agents/backup');
    return new Backups(readBackupConfig({ file: config, overrides: prefix === undefined ? {} : { prefix } }));
}

/** Backups of the whole server, to S3 or R2. For the owner. */
export function backup() {
    const command = new Command('backup').description('Backups of the whole server to S3 or Cloudflare R2: kanban export, gzipped. '
        + 'The bucket is in ~/.config/kanban/backup.json, KANBAN_BACKUP_CONFIG or KANBAN_BACKUP_BUCKET; credentials come from the AWS environment or a profile. For the owner');
    const shared = (sub: Command<[], Options>) => sub
        .option('--config <file>', 'the backup config (default: KANBAN_BACKUP_CONFIG, then ~/.config/kanban/backup.json)')
        .option('--prefix <folder>', 'the folder in the bucket, such as hourly or daily (default: the config\'s, then kanban)');

    command.addCommand(shared(new Command('export') as Command<[], Options>)
        .description('Export the server and upload it as <prefix>/kanban-<time>.tar.gz. The export is checked against its manifest on the way: '
            + 'one that was cut off isn\'t kept')
        .action((options) => withClient(async (client) => {
            const uploaded = await (await backups(options)).upload(await client.admin.export());
            printJson({ key: uploaded.key, bytes: uploaded.bytes, exportedAt: uploaded.manifest.exportedAt, ...uploaded.manifest.counts });
        })));

    command.addCommand(shared(new Command('list') as Command<[], Options>)
        .description('The backups under the prefix, newest first')
        .action(async (options) => printJson(await (await backups(options)).list())));

    command.addCommand(shared(new Command('import') as Command<[], Options>)
        .description('Restore a backup into an empty server: the latest under the prefix, or the one named. All of it, or nothing')
        .argument('[key]', 'a key from kanban backup list (default: the latest)')
        .action((key, options) => withClient(async (client) => {
            const { key: restored, tar } = await (await backups(options)).download(key);
            printJson({ key: restored, ...await client.admin.import(tar) });
        })));

    return command;
}
