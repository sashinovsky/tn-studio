import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { withChromium } from '../tools/chromium.mjs';

const root = 'E:\\TN-Studio';
const port = 4322;
const srv = spawn(process.execPath, [root + '\\server.mjs', '--port', String(port)], {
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
  throw Error('Server failed to start');
}

try {
  await waitReady();
  await withChromium(`http://127.0.0.1:${port}/packs.json`, async page => {
    const res = await page.evaluate(`(async () => {
      const { StudioRenderer, loadFonts } = await import('/web/renderer.mjs');
      const report = [];

      // TN2109 all 5 intros
      const g1 = await (await fetch('/packs/tn2109/ir/project.json')).json();
      const s1 = await (await fetch('/packs/tn2109/scenes.json')).json();
      await loadFonts(g1.fonts, u => '/packs/tn2109/' + u.replace(/^\\/+/, ''));
      for (const sc of s1.scenes.slice(0, 5)) {
        const desc = await (await fetch('/packs/tn2109/' + sc.ir)).json();
        const canvas = document.createElement('canvas');
        const r = new StudioRenderer({
          format: 'tn2109', graph: g1, scene: sc, descriptor: desc,
          canvas, values: {}, resolveUrl: u => '/packs/tn2109/' + u.replace(/^\\/+/, '')
        });
        await r.preload();
        const frames = [0, 50, 120, 200, 300, Math.min(400, sc.frames - 1)];
        const dts = [];
        for (const f of frames) {
          const t0 = performance.now();
          await r.render(f, { playing: true, resolution: 0.5 });
          dts.push(+(performance.now() - t0).toFixed(1));
        }
        const avg = dts.reduce((a, b) => a + b, 0) / dts.length;
        report.push({ pack: 'tn2109', id: sc.id, title: sc.title, avg: +avg.toFixed(1), max: Math.max(...dts), dts });
      }

      // TN2209 all 6 intros
      const g2 = await (await fetch('/packs/tn2209/ir/project.json')).json();
      const s2 = await (await fetch('/packs/tn2209/scenes.json')).json();
      await loadFonts(g2.fonts, u => '/packs/tn2209/' + u.replace(/^\\/+/, ''));
      for (const sc of s2.scenes) {
        const canvas = document.createElement('canvas');
        const r = new StudioRenderer({
          format: 'tn2209', graph: g2, scene: sc,
          canvas, values: {}, resolveUrl: u => '/packs/tn2209/' + u.replace(/^\\/+/, '')
        });
        await r.preload();
        const frames = [0, 26, 80, 150, 210, 300, sc.frames - 1];
        const dts = [];
        for (const f of frames) {
          const t0 = performance.now();
          await r.render(f, { playing: true, resolution: 0.5 });
          dts.push(+(performance.now() - t0).toFixed(1));
        }
        const steady = [];
        for (const f of [209, 210, 211, 212]) {
          const t0 = performance.now();
          await r.render(f, { playing: true, resolution: 0.5 });
          steady.push(+(performance.now() - t0).toFixed(1));
        }
        const avg = dts.reduce((a, b) => a + b, 0) / dts.length;
        const steadyAvg = steady.reduce((a, b) => a + b, 0) / steady.length;
        report.push({ pack: 'tn2209', id: sc.id, title: sc.title, avg: +avg.toFixed(1), max: Math.max(...dts), steadyAvg: +steadyAvg.toFixed(1), steadyMax: Math.max(...steady), dts });
      }

      return report;
    })()`);

    console.log('renderer-perf:', JSON.stringify(res, null, 2));
    for (const row of res) {
      assert.ok(row.avg < 45, `${row.pack}/${row.title} avg ${row.avg}ms too slow`);
      assert.ok(row.max < 250, `${row.pack}/${row.title} cold max ${row.max}ms too slow`);
      if (row.steadyMax !== undefined) {
        assert.ok(row.steadyMax < 45, `${row.pack}/${row.title} steadyMax ${row.steadyMax}ms too slow`);
      }
    }
  }, { waitFor: 'document.readyState === "complete"' });
  console.log('renderer-perf.test.mjs: ALL PASSED');
} finally {
  srv.kill();
}
