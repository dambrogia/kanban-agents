// Makes the backups' bucket, as the admin. kanban-backup, which the kanban host uses, may only read, write and list
// it (s3.json). On R2 or S3, this is the bucket and an API token or IAM user with the same rights: see
// packages/backup/README.md.
import { createRequire } from 'node:module';

const require = createRequire('/opt/kanban-agents/packages/backup/package.json');
const { S3Client, CreateBucketCommand, HeadBucketCommand } = require('@aws-sdk/client-s3');

const client = new S3Client({
    endpoint: 'http://s3:8333',
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: 'example-admin', secretAccessKey: 'example-admin-secret' },
});

try {
    await client.send(new HeadBucketCommand({ Bucket: 'kanban-backups' }));
} catch {
    await client.send(new CreateBucketCommand({ Bucket: 'kanban-backups' }));
}

console.log('the bucket kanban-backups is there');
