// Build immutable installer assets from the verified public Windows release.
import {syncRelease} from './sync-release.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir, unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('.', import.meta.url));
const read = name => readFile(path.join(root, name));
const {version}=JSON.parse(await read('../package.json'));
assert.match(version,/^\d+\.\d+\.\d+$/);
const release=JSON.parse(await read('../docs/release-'+version+'.json'));
assert.equal(release.version,version);
const {artifact,bytes,sha256,published}=release;
assert.equal(artifact, 'Suira-' + version + '-x64.exe');
assert.equal(published, true, 'Only published release bundles may be mirrored');
const digest = data => createHash('sha256').update(data).digest('hex').toUpperCase();
const source = await read('../dist/' + artifact).catch(async error => {
  if (error.code !== 'ENOENT') throw error;
  const url = 'https://github.com/huihui200739/suira-updates/releases/download/v' + version + '/' + artifact;
  const response = await fetch(url);
  assert.ok(response.ok, 'Could not retrieve published installer');
  return Buffer.from(await response.arrayBuffer());
});
assert.equal(source.length,bytes);
assert.equal(digest(source),sha256);
await syncRelease(release);
const blockSize = 8 * 1024 * 1024;
const blocks = [];
const dir = path.join(root,'public','_installer');
await mkdir(dir,{recursive:true});
for (let offset=0; offset<bytes; offset+=blockSize) {
  const block=source.subarray(offset, offset+blockSize);
  const hash=digest(block);
  blocks.push(hash);
  await writeFile(path.join(dir,hash+'.bin'),block);
}
for (const name of await readdir(dir)) {
  if (/^[A-F0-9]{64}\.bin$/.test(name) && !blocks.includes(name.slice(0,-4))) await unlink(path.join(dir,name));
}
await writeFile(path.join(root,'public','installer.json'),
  JSON.stringify({version,artifact,bytes,sha256,blockSize,blocks},null,2)+'\n');
console.log('Verified',artifact,bytes,'bytes in',blocks.length,'parts',sha256);
