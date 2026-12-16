import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = 'E:\\TN-Studio';

const packs = JSON.parse(await readFile(join(root, 'packs.json'), 'utf8'));
assert.deepEqual(packs.packs.map(p => p.id), ['tn2109', 'tn2209']);

const s2209 = JSON.parse(await readFile(join(root, 'packs/tn2209/scenes.json'), 'utf8'));
assert.equal(s2209.project, 'TN2209');

const g2209 = JSON.parse(await readFile(join(root, 'packs/tn2209/ir/project.json'), 'utf8'));
for (const asset of g2209.assets) {
  if (asset.url) {
    assert.ok(!asset.url.startsWith('/'), `Asset ${asset.id} URL must be relative: ${asset.url}`);
    const rel = decodeURIComponent(asset.url);
    await access(join(root, 'packs/tn2209', rel));
  }
}

const m2109 = JSON.parse(await readFile(join(root, 'packs/tn2109/sources_manifest.json'), 'utf8'));
const g2109 = JSON.parse(await readFile(join(root, 'packs/tn2109/ir/project.json'), 'utf8'));

for (const list of [m2109.assets, g2109.assets]) {
  for (const asset of list) {
    if (asset.kind === 'video' && asset.url) {
      assert.equal(Boolean(asset.server_decode), false, `Asset ${asset.id} must not use server_decode`);
      assert.ok(!asset.url.startsWith('/'), `Asset ${asset.id} URL must be relative: ${asset.url}`);
      assert.ok(asset.url.startsWith('sources/browser/'), `Video ${asset.id} should use fast browser proxy: ${asset.url}`);
      const file = join(root, 'packs/tn2109', decodeURIComponent(asset.url));
      await access(file);
      const { stdout } = await run('ffprobe', [
        '-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'stream=codec_name,pix_fmt,width,height',
        '-of', 'json', file
      ]);
      const stream = JSON.parse(stdout).streams[0];
      assert.equal(stream.codec_name, 'h264', `${asset.id} must be h264`);
      assert.ok(['yuv420p', 'yuvj420p'].includes(stream.pix_fmt), `${asset.id} must be 8-bit 4:2:0, got ${stream.pix_fmt}`);
      assert.ok(stream.width <= 1920 && stream.height <= 1080, `${asset.id} must be <=1080p`);
    }
  }
}

console.log('prepare-media.test.mjs: ALL PASSED');
