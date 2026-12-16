import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { withChromium } from '../tools/chromium.mjs';

const root = 'E:\\TN-Studio';
const port = 4321;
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
      const g2209 = await (await fetch('/packs/tn2209/ir/project.json')).json();
      const s2209 = await (await fetch('/packs/tn2209/scenes.json')).json();
      await loadFonts(g2209.fonts, u => '/packs/tn2209/' + u.replace(/^\\/+/, ''));

      const morning = s2209.scenes[0];
      const c1 = document.createElement('canvas');
      const r1 = new StudioRenderer({
        format: 'tn2209', graph: g2209, scene: morning, canvas: c1,
        values: { layr_1309: { text: 'ПИЗДЕЦ' } },
        resolveUrl: u => '/packs/tn2209/' + u.replace(/^\\/+/, '')
      });

      // Frame 225 is t=3.32s inside comp_1301 (after MainText out_s=3, while SaberHeaderTitle is active)
      await r1.render(225, { playing: false, resolution: 1 });
      const ctx1 = c1.getContext('2d');
      // Sample around center headline region (x: 600..1320, y: 470..610)
      const img225 = ctx1.getImageData(600, 470, 720, 140).data;
      let nonZeroAlpha225 = 0;
      let orangeOutlinePixels = 0;
      for (let i = 0; i < img225.length; i += 4) {
        if (img225[i + 3] > 20) nonZeroAlpha225++;
        // Morning inverted Saber glow is warm orange-red (high R, lower B)
        if (img225[i] > 180 && img225[i + 2] < 100 && img225[i + 3] > 60) orangeOutlinePixels++;
      }

      // Frame 210 is t=2.72s inside comp_1301 (MainText inside white pill + Saber outline around it)
      await r1.render(210, { playing: false, resolution: 1 });
      const img210 = ctx1.getImageData(600, 470, 720, 140).data;
      let brightOrange210 = 0;
      for (let i = 0; i < img210.length; i += 4) {
        if (img210[i] > 200 && img210[i + 1] > 40 && img210[i + 1] < 160 && img210[i + 2] < 60 && img210[i + 3] > 100) {
          brightOrange210++;
        }
      }

      // Test TN2109 Day long text auto-resizes plaque without overflowing frame edges, and short text shrinks plaque
      const g2109 = await (await fetch('/packs/tn2109/ir/project.json')).json();
      const s2109 = await (await fetch('/packs/tn2109/scenes.json')).json();
      await loadFonts(g2109.fonts, u => '/packs/tn2109/' + u.replace(/^\\/+/, ''));
      const day = s2109.scenes.find(s => s.id === 'comp_174');
      const desc = await (await fetch('/packs/tn2109/' + day.ir)).json();
      const c2 = document.createElement('canvas');
      const r2 = new StudioRenderer({
        format: 'tn2109', graph: g2109, scene: day, descriptor: desc, canvas: c2,
        values: { layr_61: 'Очень длинный подзаголовок', layr_62: 'ОЧЕНЬ ДЛИННЫЙ ЗАГОЛОВОК' },
        resolveUrl: u => '/packs/tn2109/' + u.replace(/^\\/+/, '')
      });
      await r2.render(day.frames - 1, { playing: false, resolution: 1 });
      const ctx2 = c2.getContext('2d');
      // Plaque auto-expands up to 1720px and leaves outer screen margins free of white text
      const comp44 = r2.comps.get('comp_44');
      const longPlaque = r2.plaqueInfo(comp44, (day.frames - 1) / day.fps);
      const outerRightEdge = ctx2.getImageData(1890, 440, 28, 200).data;
      const expandedLeftBezel = ctx2.getImageData(120, 445, 20, 20).data;
      let expandedPlaquePixels = 0, whiteOutside = 0;
      for (let i = 0; i < expandedLeftBezel.length; i += 4) {
        if (expandedLeftBezel[i + 3] > 200 && expandedLeftBezel[i + 1] < 110) expandedPlaquePixels++;
      }
      for (let i = 0; i < outerRightEdge.length; i += 4) {
        if (outerRightEdge[i] > 220 && outerRightEdge[i + 1] > 220 && outerRightEdge[i + 2] > 220) whiteOutside++;
      }

      const c2Short = document.createElement('canvas');
      const r2Short = new StudioRenderer({
        format: 'tn2109', graph: g2109, scene: day, descriptor: desc, canvas: c2Short,
        values: { layr_61: 'тв', layr_62: 'ТВ' },
        resolveUrl: u => '/packs/tn2109/' + u.replace(/^\\/+/, '')
      });
      await r2Short.render(day.frames - 1, { playing: false, resolution: 1 });
      const shortPlaque = r2Short.plaqueInfo(comp44, (day.frames - 1) / day.fps);
      const shortCenter = c2Short.getContext('2d').getImageData(900, 520, 120, 80).data;
      const shortOuterLeft = c2Short.getContext('2d').getImageData(640, 520, 20, 40).data;
      let shortWhitePixels = 0, shortEdgePlaquePixels = 0;
      for (let i = 0; i < shortCenter.length; i += 4) {
        if (shortCenter[i] > 220 && shortCenter[i + 1] > 220 && shortCenter[i + 2] > 220) shortWhitePixels++;
      }
      for (let i = 0; i < shortOuterLeft.length; i += 4) {
        if (shortOuterLeft[i + 1] < 110) shortEdgePlaquePixels++;
      }

      // Check TN2209 Day & Evening closing titles use "теледрочерские" / "НОВОСТИ"
      const day2209 = s2209.scenes.find(s => s.id === 'comp_2042');
      const evn2209 = s2209.scenes.find(s => s.id === 'comp_1');
      const closingOk = [day2209, evn2209].every(sc =>
        sc.titles.some(t => t.text === 'НОВОСТИ') && sc.titles.some(t => t.text === 'теледрочерские')
      );

      // Test #2: TN2109 Light sub text solid color override works
      const light = s2109.scenes.find(s => s.id === 'comp_2');
      const lightDesc = await (await fetch('/packs/tn2109/' + light.ir)).json();
      const cLight = document.createElement('canvas');
      const rLight = new StudioRenderer({
        format: 'tn2109', graph: g2109, scene: light, descriptor: lightDesc, canvas: cLight,
        values: { 'layr_909.fill.1.3': [0, 0.2, 1] },
        resolveUrl: u => '/packs/tn2109/' + u.replace(/^\\/+/, '')
      });
      await rLight.render(499, { playing: false, resolution: 1 });
      const subBox = cLight.getContext('2d').getImageData(620, 325, 220, 50).data;
      let blueSubPixels = 0;
      for (let i = 0; i < subBox.length; i += 4) {
        if (subBox[i + 2] > 200 && subBox[i] < 60 && subBox[i + 1] < 100) blueSubPixels++;
      }

      // Test #3b: TN2209 multi-line text uses sane line height (>= 0.9 * fontSize, not 28px)
      const { computeTextLayout } = await import('/web/vectors.mjs');
      const comp1301 = g2209.compositions.find(c => c.id === 'comp_1301');
      const mainTextLayer = comp1301.layers.find(l => l.id === 'layr_1309');
      const tmpCtx = document.createElement('canvas').getContext('2d');
      const multiLayout = computeTextLayout(tmpCtx, mainTextLayer, 2.0, 25, { text: 'АААА\\nББББ' }, null);
      const multiLeading = multiLayout.leading;

      // Test #4: PixelEffects LUT state-machine without preload()
      const { PixelEffects } = await import('/web/layer-effects.mjs');
      const px = new PixelEffects();
      const testCanvas = document.createElement('canvas');
      testCanvas.width = 4; testCanvas.height = 4;
      const tctx = testCanvas.getContext('2d');
      tctx.fillStyle = 'rgba(255,255,255,1)';
      tctx.fillRect(0, 0, 4, 4);
      const idCurve = {
        channels: Object.fromEntries(['rgb','red','green','blue','alpha'].map(k => [
          k, { lookup: Array.from({ length: 256 }, (_, i) => k === 'alpha' && i === 255 ? 0.5 : i / 255) }
        ]))
      };
      px.apply(tctx, 1, null, 0, idCurve); // op=1 first
      const d2 = document.createElement('canvas'); d2.width = 4; d2.height = 4;
      const d2ctx = d2.getContext('2d'); d2ctx.fillStyle = '#fff'; d2ctx.fillRect(0, 0, 4, 4);
      px.apply(d2ctx, 3, null, 0); // op=3 overwrote LUT before fix
      tctx.fillStyle = 'rgba(255,255,255,1)';
      tctx.fillRect(0, 0, 4, 4);
      px.apply(tctx, 1, null, 0, idCurve); // op=1 again with same curve
      const lutAlpha = tctx.getImageData(0, 0, 1, 1).data[3];

      return {
        nonZeroAlpha225, orangeOutlinePixels, brightOrange210, whiteOutside,
        longBoxW: longPlaque?.boxW, expandedPlaquePixels, shortBoxW: shortPlaque?.boxW,
        shortWhitePixels, shortEdgePlaquePixels, closingOk, blueSubPixels, multiLeading, lutAlpha
      };
    })()`);
    console.log('saber-text metrics:', res);
    assert.ok(res.orangeOutlinePixels > 200, `Expected Saber orange outline pixels at f225, got ${res.orangeOutlinePixels}`);
    assert.ok(res.brightOrange210 > 200, `Expected Saber glow around MainText at f210, got ${res.brightOrange210}`);
    assert.equal(res.whiteOutside, 0, `Expected unclipped text inside TN2109 expanded plate, got ${res.whiteOutside} white pixels outside`);
    assert.ok(res.longBoxW > 1400 && res.expandedPlaquePixels > 50, `Expected TN2109 plaque to auto-expand for long text, got boxW=${res.longBoxW}, px=${res.expandedPlaquePixels}`);
    assert.ok(res.shortBoxW < 400 && res.shortWhitePixels > 200 && res.shortEdgePlaquePixels === 0, `Expected TN2109 plaque to shrink cleanly with centered short text`);
    assert.equal(res.closingOk, true, 'Expected TN2209 Day & Evening closing titles to be теледрочерские / НОВОСТИ');
    assert.ok(res.blueSubPixels > 50, `Expected TN2109 sub text solid color override, got ${res.blueSubPixels}`);
    assert.ok(res.multiLeading >= 110, `Expected multi-line leading >= 110px (not collapsed 28px), got ${res.multiLeading}`);
    assert.ok(res.lutAlpha > 100, `Expected PixelEffects LUT to survive op=3, got alpha=${res.lutAlpha}`);
  }, { waitFor: 'document.readyState === "complete"' });
  console.log('saber-text.test.mjs: ALL PASSED');
} finally {
  srv.kill();
}
