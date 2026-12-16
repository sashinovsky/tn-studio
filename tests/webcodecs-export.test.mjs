import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { withChromium } from '../tools/chromium.mjs';

const run = promisify(execFile);
const root = 'E:\\TN-Studio';
const port = 4325;
const srv = spawn(process.execPath, [root + '\\server.mjs', '--port', String(port)], {
  cwd: root, stdio: ['ignore', 'pipe', 'pipe']
});

async function waitReady() {
  for (let i = 0; i < 30; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/packs.json`)).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw Error('Server failed to start');
}

const tmp = await mkdtemp(join(tmpdir(), 'tn-studio-wc-'));
try {
  await waitReady();
  await withChromium(`http://127.0.0.1:${port}/packs.json`, async page => {
    const out = await page.evaluate(`(async () => {
      const { StudioRenderer, loadFonts } = await import('/web/renderer.mjs');
      const { exportBrowserMp4 } = await import('/web/export-webcodecs.mjs');

      const g2 = await (await fetch('/packs/tn2209/ir/project.json')).json();
      const s2 = await (await fetch('/packs/tn2209/scenes.json')).json();
      await loadFonts(g2.fonts, u => '/packs/tn2209/' + u.replace(/^\\/+/, ''));
      const morning = s2.scenes[0];
      const canvas = document.createElement('canvas');
      const renderer = new StudioRenderer({
        format: 'tn2209', graph: g2, scene: morning, canvas, values: {},
        resolveUrl: u => '/packs/tn2209/' + u.replace(/^\\/+/, '')
      });

      const blobWithAudio = await exportBrowserMp4({
        renderer,
        scene: morning,
        track: { ...morning.sound, url: '/packs/tn2209/' + morning.sound.url },
        background: '#0b0c0d',
        frames: 30
      });
      const blobNoAudio = await exportBrowserMp4({
        renderer,
        scene: morning,
        track: null,
        background: '#0b0c0d',
        frames: 15
      });

      const toB64 = async b => {
        const bytes = new Uint8Array(await b.arrayBuffer());
        let s = '';
        for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
        return btoa(s);
      };
      return {
        typeA: blobWithAudio.type,
        b64A: await toB64(blobWithAudio),
        typeB: blobNoAudio.type,
        b64B: await toB64(blobNoAudio)
      };
    })()`);

    const fileA = join(tmp, 'with_audio.mp4');
    await writeFile(fileA, Buffer.from(out.b64A, 'base64'));
    const probeA = JSON.parse((await run('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-of', 'json', fileA])).stdout).streams;
    const vidA = probeA.find(s => s.codec_type === 'video');
    const audA = probeA.find(s => s.codec_type === 'audio');
    assert.ok(vidA, 'Expected video stream');
    assert.equal(vidA.width, 1920);
    assert.equal(vidA.height, 1080);
    assert.equal(Number(vidA.nb_read_frames), 30);
    assert.ok(audA, 'Expected audio stream when track provided');

    const fileB = join(tmp, 'no_audio.mp4');
    await writeFile(fileB, Buffer.from(out.b64B, 'base64'));
    const probeB = JSON.parse((await run('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-of', 'json', fileB])).stdout).streams;
    const vidB = probeB.find(s => s.codec_type === 'video');
    assert.equal(Number(vidB.nb_read_frames), 15);
    assert.equal(probeB.some(s => s.codec_type === 'audio'), false);
  }, { waitFor: 'document.readyState === "complete"' });
  console.log('webcodecs-export.test.mjs: ALL PASSED');
} finally {
  srv.kill();
  await rm(tmp, { recursive: true, force: true });
}
