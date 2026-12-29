import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { safePath } from '../lifeboat/plugins.mjs';
import { missingFrom, parseObjectRow, storageObjectUrl } from '../lifeboat/source.mjs';

const PG = 'LIFEBOAT_PG_URL';
const URL = 'LIFEBOAT_SUPABASE_URL';
const SERVICE = 'LIFEBOAT_SUPABASE_SERVICE_ROLE_KEY';
const ANON = 'LIFEBOAT_SUPABASE_ANON_KEY';
const S3 = 'LIFEBOAT_SUPABASE_S3_ENDPOINT';
const EMAIL = 'LIFEBOAT_BACKUP_USER_EMAIL';
const PASSWORD = 'LIFEBOAT_BACKUP_USER_PASSWORD';

test('service role is enough for a Supabase job, and a backup user still is', () => {
  const pg = { [PG]: 'postgres://ro@db/postgres', [URL]: 'https://ref.supabase.co' };
  assert.deepEqual(missingFrom(pg), [SERVICE]);
  assert.deepEqual(missingFrom({ ...pg, [SERVICE]: 'eyJ.service' }), []);
  assert.deepEqual(missingFrom({
    ...pg,
    [ANON]: 'anon',
    [S3]: 'https://ref.supabase.co/storage/v1/s3',
    [EMAIL]: 'backup@example.test',
    [PASSWORD]: 'secret',
  }), []);
  assert.deepEqual(missingFrom({ ...pg, [EMAIL]: 'backup@example.test' }), [ANON, S3, PASSWORD]);
});

test('parses a storage.objects row and builds the download URL', () => {
  const row = parseObjectRow(JSON.stringify({
    bucket: 'documents',
    name: 'company/process/1730000000_Passport (scan) & photo.pdf',
    size: 52428800,
    mtime: 1730000000.5,
  }));
  assert.equal(row.bucket, 'documents');
  assert.equal(row.key, 'company/process/1730000000_Passport (scan) & photo.pdf');
  assert.equal(row.size, 52428800);
  assert.equal(row.lastModified.toISOString(), '2024-10-27T03:33:20.500Z');
  assert.equal(
    storageObjectUrl('https://abc.supabase.co/', 'documents', row.key),
    'https://abc.supabase.co/storage/v1/object/documents/company/process/1730000000_Passport%20%28scan%29%20%26%20photo.pdf',
  );
  assert.equal(
    storageObjectUrl('https://abc.supabase.co', 'task-attachments', 'companies/c/tasks/t/file-id'),
    'https://abc.supabase.co/storage/v1/object/task-attachments/companies/c/tasks/t/file-id',
  );
  assert.throws(() => parseObjectRow('{"bucket":"documents","name":"","size":1,"mtime":0}'));
});

test('service role download is one GET and writes the bytes', async () => {
  const body = Buffer.from('%PDF-1.7 fake passport scan');
  let seen = null;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen = {
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        apikey: req.headers.apikey,
        body: Buffer.concat(chunks),
      };
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': String(body.length) });
      res.end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const file = path.join(mkdtempSync(`${tmpdir()}/lb-obj-`), 'out.bin');
  const key = 'company/process/Passport (scan) & photo.pdf';
  const source = pathToFileURL(path.join(import.meta.dirname, '../lifeboat/source.mjs')).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { downloadObject } from ${JSON.stringify(source)};
    await downloadObject('documents', ${JSON.stringify(key)}, ${JSON.stringify(file)});
  `], {
    env: {
      ...process.env,
      LIFEBOAT_SUPABASE_URL: `http://127.0.0.1:${port}`,
      LIFEBOAT_SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role',
    },
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const code = await new Promise((resolve) => child.on('close', resolve));
  await new Promise((resolve) => server.close(resolve));
  assert.equal(code, 0, stderr);
  assert.equal(seen.method, 'GET');
  assert.equal(seen.body.length, 0);
  assert.equal(seen.authorization, 'Bearer fake-service-role');
  assert.equal(seen.apikey, 'fake-service-role');
  assert.equal(decodeURIComponent(seen.url), `/storage/v1/object/documents/${key}`);
  assert.deepEqual(readFileSync(file), body);
});

test('a bucket id with a quote is not pasted into the object query', async () => {
  const source = pathToFileURL(path.join(import.meta.dirname, '../lifeboat/source.mjs')).href;
  // listObjects is what calls the query. Drive it through a child that has no database:
  // a bad bucket id must throw before psql runs.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { listObjects } from ${JSON.stringify(source)};
    try {
      for await (const _ of listObjects("documents'; drop table storage.objects; --")) process.exit(2);
      process.exit(3);
    } catch (e) {
      if (!String(e.message).includes('unexpected bucket id')) { console.error(e); process.exit(4); }
      process.exit(0);
    }
  `], {
    env: { ...process.env, LIFEBOAT_SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role', LIFEBOAT_SUPABASE_URL: 'http://127.0.0.1' },
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 0, stderr);
});

test('stores nested object keys and refuses to climb out of the bucket', () => {
  assert.equal(safePath('documents', 'company/process/scan.pdf'), 'documents/company/process/scan.pdf');
  assert.equal(safePath('task-attachments', 'companies/c/tasks/t/file'), 'task-attachments/companies/c/tasks/t/file');
  assert.throws(() => safePath('documents', '../etc/passwd'));
  assert.throws(() => safePath('documents', 'a//b'));
});
