# @kanban-agents/backup

Backups of a kanban server in an S3 bucket, or a bucket on an S3-compatible service such as Cloudflare R2. A backup is the server's export (see [`kanban export`](../cli/README.md#backups)), gzipped, at `<prefix>/kanban-<time>.tar.gz`. The CLI runs it:

```sh
kanban backup export --prefix hourly     # export the server and upload it
kanban backup list --prefix hourly       # the backups under the prefix, newest first
kanban backup import --prefix hourly     # restore the latest into an empty server
kanban backup import hourly/kanban-2026-12-15T09-00-00Z.tar.gz   # or the one named
```

Each needs the owner's token, as `kanban export` and `kanban import` do. `list` needs none.

**An upload is checked on the way.** The export is read as it streams to the bucket, and each file is checked against its manifest. If the export was cut off or damaged, the upload is aborted and nothing is stored, so every backup in the bucket is a whole export.

## Config

`~/.config/kanban/backup.json`, or the file named by `--config` or `KANBAN_BACKUP_CONFIG`, which must then be there. Environment variables win over the file, and `--prefix` over both.

| Field | Variable | |
|---|---|---|
| `bucket` | `KANBAN_BACKUP_BUCKET` | Required |
| `prefix` | `KANBAN_BACKUP_PREFIX` | The folder in the bucket. Default `kanban` |
| `endpoint` | `KANBAN_BACKUP_ENDPOINT` | For R2 and other S3-compatible services: a URL without a path. Left out for S3 |
| `region` | `KANBAN_BACKUP_REGION` | `auto` when there is an endpoint. For S3, the bucket's region, or `AWS_REGION` when left out |
| `forcePathStyle` | | `true` for a service that needs the bucket in the path, not the host name |
| `profile` | | A profile in `~/.aws/credentials` and `~/.aws/config` |
| `kmsKeyId` | | S3 only: encrypt each backup with this KMS key, rather than the bucket's default encryption |

**Credentials never go in this file**, which refuses fields it doesn't know. They come from the AWS SDK's usual chain: `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, `AWS_PROFILE` or `profile`, `~/.aws/credentials`, or the instance's role.

### Cloudflare R2

1. Create a bucket, and an R2 API token with **Object Read & Write** on it. Its access key ID and secret are S3 credentials.
2. Give them to the user that runs the backups, in its environment or as a profile:

   ```ini
   # ~/.aws/credentials, mode 600
   [r2]
   aws_access_key_id = …
   aws_secret_access_key = …
   ```

3. The config, with your account ID:

   ```json
   { "bucket": "kanban-backups", "endpoint": "https://<account ID>.r2.cloudflarestorage.com", "profile": "r2" }
   ```

The region defaults to `auto` with an endpoint. The SDK only sends the checksums S3 requires, so R2 accepts every request. `kmsKeyId` doesn't apply: R2 encrypts every object itself.

### S3

A private bucket, and a user or role that may `s3:PutObject`, `s3:GetObject` and `s3:ListBucket` on it (and `s3:AbortMultipartUpload`, for uploads that fail):

```json
{ "bucket": "kanban-backups", "region": "eu-west-1" }
```

S3 encrypts every object by default. Set `kmsKeyId` to use a KMS key of your own: the user then needs `kms:GenerateDataKey` on it, and `kms:Decrypt` to restore.

## Schedules and retention

Run the backups from cron, as the user with the owner's token in `~/.config/kanban/client.json`, one prefix per schedule:

```cron
5 * * * *   kanban backup export --prefix hourly
15 3 * * *  kanban backup export --prefix daily
```

Cron has a short `PATH`, so you may need the full path to `kanban` and `node`. A backup that fails exits non-zero, with the reason on stderr, so cron can mail it.

Old backups are removed by the bucket, with a lifecycle rule per prefix, not by this package:

- **S3:** a lifecycle rule for each prefix, such as `hourly/` expiring objects after 2 days, and `daily/` after 30. Add one that aborts incomplete multipart uploads after a day.
- **R2:** an object lifecycle rule for each prefix in the bucket's settings, such as deleting `hourly/` objects after 2 days and `daily/` after 30.

## Restoring

`kanban backup import` restores into an **empty** server: no tickets, board counters or board config. On a new server, create the first owner token with `kanban-server token create human --role human`, point the CLI at it, and import. It restores all of it, or nothing.

Restoring rolls the server back to the time of the backup: anything since is gone. The owner's and dispatchers' tokens come back as they were, so they work again without new ones. Agent tokens and runs in progress don't: a ticket that a run held comes back free, and a dispatcher picks it up again.

## What a backup holds

Every board config, the board counters, every ticket with its markdown, attachments and log, and the owner's and dispatchers' tokens, as the sha256 of each secret. A hash can't be turned back into the token, but whoever has a backup can restore a server that accepts those tokens. **Keep the bucket private**, and give the backups' credentials only to the user that runs them.
