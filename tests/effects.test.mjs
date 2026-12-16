import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isIdentityCurve, linearWipeAmount } from '../web/layer-effects.mjs';
import { validPaint } from '../web/paint.mjs';
import { clamp, value } from '../web/animation.mjs';

assert.equal(clamp(15, 0, 10), 10);
assert.equal(clamp(-3, 0, 10), 0);

// Identity curve detection
const linearLookup = Array.from({ length: 256 }, (_, i) => i / 255);
const idCurve = {
  channels: {
    rgb: { lookup: linearLookup },
    red: { lookup: linearLookup },
    green: { lookup: linearLookup },
    blue: { lookup: linearLookup },
    alpha: { lookup: linearLookup }
  }
};
assert.equal(isIdentityCurve(idCurve), true);

const nonIdCurve = {
  channels: {
    ...idCurve.channels,
    alpha: { lookup: linearLookup.map((v, i) => (i === 74 ? 126 / 255 : v)) }
  }
};
assert.equal(isIdentityCurve(nonIdCurve), false);
assert.equal(isIdentityCurve(null), true);

// Check real curve from comp_1301
const g2 = JSON.parse(await readFile('E:\\TN-Studio\\packs\\tn2209\\ir\\project.json', 'utf8'));
const comp1301 = g2.compositions.find(c => c.id === 'comp_1301');
const saberLayer = comp1301.layers.find(l => l.id === 'layr_1308');
const curvesFx = saberLayer.properties['ADBE Effect Parade'].properties.find(f => f.match === 'ADBE CurvesCustom');
const curveVal = value(curvesFx.properties.find(p => p.match === 'ADBE CurvesCustom-0001'), 0, 25);
assert.equal(isIdentityCurve(curveVal), false);

// Linear wipe helper
const wipeFx = {
  match: 'ADBE Linear Wipe',
  enabled: true,
  properties: [
    {
      match: 'ADBE Linear Wipe-0001',
      keys: [
        { t_s: 0, value: 100, out_mode: 'linear' },
        { t_s: 1, value: 0, in_mode: 'linear' }
      ]
    }
  ]
};
assert.equal(linearWipeAmount(wipeFx, 0, 25), 100);
assert.equal(linearWipeAmount(wipeFx, 0.5, 25), 50);
assert.equal(linearWipeAmount(wipeFx, 1, 25), 0);

// Paint validation
assert.equal(validPaint([1, 0.5, 0]), true);
assert.equal(validPaint({ angle: 90, stops: [{ offset: 0, color: [0, 0, 0] }, { offset: 1, color: [1, 1, 1] }] }), true);
assert.equal(validPaint({ angle: 90, stops: [{ offset: 0, color: [0, 0, 0] }] }), false);

console.log('effects.test.mjs: ALL PASSED');
