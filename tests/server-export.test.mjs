import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';

const run = promisify(execFile);
const root = 'E:\\TN-Studio';

function makeSolidPng(width, height, r, g, b, a = 255) {
  const rowLen = 1 + width * 4;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    const off = y * rowLen;
    raw[off] = 0;
    for (let x = 0; x < width; x++) {
      const p = off + 1 + x * 4;
      raw[p] = r; raw[p + 1] = g; raw[p + 2] = b; raw[p + 3] = a;
    }
  }
  const crcTable = new Uint32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    return c >>> 0;
  });
  const crc32 = buf => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

const port = 4319;
const srv = spawn(process.execPath, [join(root, 'server.mjs'), '--port', String(port)], {
  cwd: root, stdio: ['ignore', 'pipe', 'pipe']
});

async function waitReady() {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/packs.json`);
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw Error('Server did not start');
}

const tmp = await mkdtemp(join(tmpdir(), 'tn-studio-srv-test-'));
try {
  await waitReady();

  const packsRes = await fetch(`http://127.0.0.1:${port}/packs.json`);
  assert.equal(packsRes.status, 200);
  const packs = await packsRes.json();
  assert.equal(packs.packs.length, 2);

  const infoRes = await fetch(`http://127.0.0.1:${port}/api/info`);
  assert.equal(infoRes.status, 200);
  const info = await infoRes.json();
  assert.equal(info.mode, 'local');

  // Test Cyrillic & # URL + Range
  const cyrRes = await fetch(`http://127.0.0.1:${port}/packs/tn2209/sources/audio/%D1%82%D0%BD%D0%B4%D0%B5%D0%BD%D1%8C.mp3`, {
    headers: { Range: 'bytes=0-99' }
  });
  assert.equal(cyrRes.status, 206);
  assert.equal((await cyrRes.arrayBuffer()).byteLength, 100);

  // Test streaming PNG export (MP4 & MOV)
  const png = makeSolidPng(160, 90, 255, 80, 40, 200);
  for (const format of ['mp4', 'mov']) {
    const startRes = await fetch(`http://127.0.0.1:${port}/api/export/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        format, width: 160, height: 90, fps: 25, frames: 5,
        sceneName: 'test-scene', packId: 'tn2209'
      })
    });
    assert.equal(startRes.status, 201);
    const { id } = await startRes.json();

    for (let f = 0; f < 5; f++) {
      const fRes = await fetch(`http://127.0.0.1:${port}/api/export/${id}/frame`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: png
      });
      assert.equal(fRes.status, 200);
    }

    const finRes = await fetch(`http://127.0.0.1:${port}/api/export/${id}/finish`, { method: 'POST' });
    assert.equal(finRes.status, 200);
    let job = await finRes.json();
    while (job.state === 'running') {
      await new Promise(r => setTimeout(r, 150));
      job = await (await fetch(`http://127.0.0.1:${port}/api/export/${id}`)).json();
    }
    assert.equal(job.state, 'done', job.message);

    const vidBytes = Buffer.from(await (await fetch(`http://127.0.0.1:${port}${job.download}`)).arrayBuffer());
    const outFile = join(tmp, `out.${format}`);
    await writeFile(outFile, vidBytes);
    const { stdout } = await run('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-of', 'json', outFile]);
    const v = JSON.parse(stdout).streams.find(s => s.codec_type === 'video');
    assert.equal(Number(v.nb_read_frames), 5);
    assert.equal(v.width, 160);
    assert.equal(v.height, 90);
    if (format === 'mp4') assert.equal(v.codec_name, 'h264');
    if (format === 'mov') {
      assert.equal(v.codec_name, 'prores');
      assert.ok(v.pix_fmt.startsWith('yuva'));
    }
  }

  // Test #1: ffmpeg early exit / EPIPE does not crash server or hang pushFrame
  const badSess = await fetch(`http://127.0.0.1:${port}/api/export/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      format: 'mp4', width: 160, height: 90, fps: 25, frames: 2,
      sceneName: 'bad-sound', packId: 'tn2209',
      sound: { data: 'data:audio/wav;base64,AAAA', start: 0, in: 0, out: 1, gain: [1, 1] }
    })
  });
  assert.equal(badSess.status, 201);
  const bad = await badSess.json();
  // Push frames with slight delay so ffmpeg can fail on invalid wav without crashing server
  await new Promise(r => setTimeout(r, 250));
  for (let i = 0; i < 4; i++) {
    await fetch(`http://127.0.0.1:${port}/api/export/${bad.id}/frame`, {
      method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png
    });
  }
  await fetch(`http://127.0.0.1:${port}/api/export/${bad.id}/finish`, { method: 'POST' });
  const stillAlive = await fetch(`http://127.0.0.1:${port}/packs.json`);
  assert.equal(stillAlive.status, 200, 'Server must stay alive after ffmpeg failure');

  console.log('server-export.test.mjs: ALL PASSED');
} finally {
  srv.kill();
  await rm(tmp, { recursive: true, force: true });
}
