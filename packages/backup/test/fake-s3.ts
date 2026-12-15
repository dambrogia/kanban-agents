import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

export type FakeObject = { body: Buffer; headers: IncomingMessage['headers']; modifiedAt: Date };

/**
 * Just enough of S3, path-style, for the backups: PutObject, GetObject, DeleteObject and ListObjectsV2, which
 * answers pageSize keys at a time so pagination is used. Every request is recorded.
 */
export async function fakeS3({ pageSize = 2 }: { pageSize?: number } = {}) {
    const objects = new Map<string, FakeObject>();
    const requests: { method: string; path: string; query: URLSearchParams; headers: IncomingMessage['headers'] }[] = [];

    const server = createServer(async (request, response) => {
        const url = new URL(request.url ?? '/', 'http://localhost');
        const chunks: Buffer[] = [];

        for await (const chunk of request) {
            chunks.push(chunk as Buffer);
        }

        requests.push({ method: request.method ?? '', path: url.pathname, query: url.searchParams, headers: request.headers });
        const [, bucket = '', ...rest] = url.pathname.split('/');
        const key = decodeURIComponent(rest.join('/'));
        const id = `${bucket}/${key}`;

        if (request.method === 'PUT' && key !== '') {
            objects.set(id, { body: Buffer.concat(chunks), headers: request.headers, modifiedAt: new Date() });
            response.writeHead(200, { ETag: '"etag"' }).end();
        } else if (request.method === 'GET' && key === '' && url.searchParams.get('list-type') === '2') {
            const prefix = url.searchParams.get('prefix') ?? '';
            const keys = [...objects.keys()].filter((found) => found.startsWith(`${bucket}/${prefix}`)).map((found) => found.slice(bucket.length + 1)).sort();
            const start = Number(url.searchParams.get('continuation-token') ?? '0');
            const page = keys.slice(start, start + pageSize);
            const truncated = start + pageSize < keys.length;
            const contents = page.map((found) => {
                const object = objects.get(`${bucket}/${found}`)!;
                return `<Contents><Key>${escape(found)}</Key><LastModified>${object.modifiedAt.toISOString()}</LastModified><Size>${object.body.length}</Size><ETag>"etag"</ETag></Contents>`;
            }).join('');

            response.writeHead(200, { 'Content-Type': 'application/xml' }).end(
                '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
                + `<Name>${bucket}</Name><Prefix>${escape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${pageSize}</MaxKeys>`
                + `<IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${start + pageSize}</NextContinuationToken>` : ''}${contents}</ListBucketResult>`,
            );
        } else if (request.method === 'GET' && objects.has(id)) {
            const object = objects.get(id)!;
            response.writeHead(200, { 'Content-Length': object.body.length, 'Content-Type': String(object.headers['content-type'] ?? 'application/octet-stream') }).end(object.body);
        } else if (request.method === 'DELETE') {
            objects.delete(id);
            response.writeHead(204).end();
        } else {
            response.writeHead(404, { 'Content-Type': 'application/xml' }).end('<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>not here</Message></Error>');
        }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    return {
        endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        objects,
        requests,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

function escape(text: string): string {
    return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
