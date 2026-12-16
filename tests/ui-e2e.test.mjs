import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { withChromium } from '../tools/chromium.mjs';

const root = 'E:\\TN-Studio';
const port = 4326;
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

try {
  await waitReady();
  await withChromium(`http://127.0.0.1:${port}/`, async page => {
    const errors = [];
    // Verify initial TN2209 Russian UI
    const initial = await page.evaluate(`(() => {
      const packBtns = [...document.querySelectorAll('#pack-switch button')].map(b => ({ id: b.dataset.pack, pressed: b.getAttribute('aria-pressed') }));
      const sceneCount = document.querySelectorAll('#scenes .edition, #scenes .scene-option').length;
      const title = document.title;
      const exportBtnText = document.getElementById('export')?.textContent?.trim();
      const formatOpts = [...document.querySelectorAll('#format option')].map(o => o.value);
      const transportSvgs = document.querySelectorAll('.transport svg.icon').length;
      const prevText = document.getElementById('prev')?.textContent?.trim();
      const playText = document.getElementById('play')?.textContent?.trim();
      const nextText = document.getElementById('next')?.textContent?.trim();
      const dialogCloseSvg = document.querySelector('#export-dialog .dialog-head svg.icon') !== null;
      return { packBtns, sceneCount, title, exportBtnText, formatOpts, transportSvgs, prevText, playText, nextText, dialogCloseSvg };
    })()`);
    assert.equal(initial.title, 'TN Studio — Редактор интро');
    assert.equal(initial.sceneCount, 6);
    assert.deepEqual(initial.formatOpts, ['mp4', 'mov']);
    assert.equal(initial.packBtns.find(b => b.id === 'tn2209')?.pressed, 'true');
    assert.ok(initial.transportSvgs >= 6, 'Expected SVG icons in transport');
    assert.equal(initial.prevText, '', 'Prev button must use SVG icon, not text/Unicode glyph');
    assert.equal(initial.playText, '', 'Play button must use SVG icon, not text/Unicode glyph');
    assert.equal(initial.nextText, '', 'Next button must use SVG icon, not text/Unicode glyph');
    assert.equal(initial.dialogCloseSvg, true, 'Dialog close button must use SVG icon');

    // Switch pack to TN2109
    const tn2109 = await page.evaluate(`(async () => {
      await window.tnStudio.setPack('tn2109');
      const scenes = document.querySelectorAll('#scenes .edition').length;
      const markers = document.querySelector('#scenes details.markers-group') !== null;
      const dataUrl = await window.tnStudio.renderFrame(150);
      return { scenes, markers, hasPng: dataUrl.startsWith('data:image/png') };
    })()`);
    assert.equal(tn2109.scenes >= 5, true);
    assert.equal(tn2109.markers, true);
    assert.equal(tn2109.hasPng, true);

    // Switch back to TN2209 & import legacy TN2202 preset (including explicit pack: "tn2202")
    const legacy = await page.evaluate(`(async () => {
      await window.tnStudio.setPack('tn2109');
      // Enable guides in TN2109 (#8) then switch to TN2209
      const safeBtn = document.getElementById('safe');
      if (safeBtn.getAttribute('aria-pressed') !== 'true') safeBtn.click();
      await window.tnStudio.setPack('tn2209');
      const screenHiddenAfterSwitch = getComputedStyle(document.getElementById('screen')).visibility === 'hidden';
      const guideOutHidden = document.getElementById('guide-output').hidden;

      await window.tnStudio.restore({
        version: 1,
        pack: 'tn2202',
        scene: 'comp_1649',
        values: { layr_1309: { text: 'ТЕСТ' } }
      });
      const currentSettings = window.tnStudio.settings();
      let badMsg = '';
      try {
        await window.tnStudio.restore({ version: 99, values: [] });
      } catch (e) {
        badMsg = e.message;
      }
      let bad2109Msg = '';
      try {
        await window.tnStudio.restore({ version: 1, pack: 'tn2109', scene: 'comp_2', values: { 'layr_909.fontSize': -10 } });
      } catch (e) {
        bad2109Msg = e.message;
      }
      const png = await window.tnStudio.renderFrame(210);
      return {
        pack: currentSettings.pack, text: currentSettings.values.layr_1309?.text,
        badMsg, bad2109Msg, screenHiddenAfterSwitch, guideOutHidden,
        hasPng: png.startsWith('data:image/png')
      };
    })()`);
    assert.equal(legacy.pack, 'tn2209');
    assert.equal(legacy.text, 'ТЕСТ');
    assert.ok(legacy.badMsg.length > 0);
    assert.ok(legacy.bad2109Msg.length > 0, 'Expected invalid TN2109 fontSize to reject');
    assert.equal(legacy.screenHiddenAfterSwitch, false, '#screen must not stay hidden after switching from TN2109 guides');
    assert.equal(legacy.guideOutHidden, true, '#guide-output must hide on TN2209 switch');
    assert.equal(legacy.hasPng, true);

    // Test mobile viewport (390x844) no horizontal overflow
    await page.command('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true
    });
    const mobile = await page.evaluate(`({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth
    })`);
    assert.ok(mobile.scrollW <= mobile.innerW, `Mobile overflow: scrollW=${mobile.scrollW} > innerW=${mobile.innerW}`);
  });

  // Also test simulated static hosting mode (?static=1)
  await withChromium(`http://127.0.0.1:${port}/?static=1`, async page => {
    const stat = await page.evaluate(`(() => {
      const formatHidden = document.querySelector('.export-format')?.hidden;
      const mode = document.documentElement.dataset.hosting;
      return { formatHidden, mode };
    })()`);
    assert.equal(stat.mode, 'static');
    assert.equal(stat.formatHidden, true);
  });

  console.log('ui-e2e.test.mjs: ALL PASSED');
} finally {
  srv.kill();
}
