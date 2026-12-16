import { clamp } from './animation.mjs';
import { effectValue, layerEffects } from './layer-effects.mjs';
import { computeTextLayout, rgba } from './vectors.mjs';

function renderSaberSurface(target, comp, time, edit, glowColor, glowIntensity, coreSize, postFx, env, dashSpec = null) {
  const { pixels, resolution, take, release, baseMatrix } = env;
  const width = Math.ceil(comp.width * resolution);
  const height = Math.ceil(comp.height * resolution);
  const fps = comp.fps;

  const surface = take(width, height);
  const layout = computeTextLayout(surface, target, time, fps, edit, null);
  if (!layout) {
    release(surface);
    return null;
  }

  const { doc, lines, leading, motion, sx, sy, resize, originX, originY, left, right, top, bottom } = layout;
  const bakeOffsetX = dashSpec ? baseMatrix.e : comp.width / 2;
  const bakeOffsetY = dashSpec ? baseMatrix.f : comp.height / 2;
  const bakeLocal = new DOMMatrix([baseMatrix.a, baseMatrix.b, baseMatrix.c, baseMatrix.d, bakeOffsetX, bakeOffsetY]);
  const projection = new DOMMatrix().scale(width / comp.width, height / comp.height);
  const targetMatrix = projection.multiply(bakeLocal);

  const glowScale = Math.max(0.5, glowIntensity / 25) * resolution;
  // AE Saber Glow 1..4 has strongest energy in wide ambient glow (Size 60/20) and subtle tight glow (Size 8/3)
  const ambientBlurPx = Math.max(8, coreSize * 12.0) * glowScale;
  const mediumBlurPx = Math.max(4, coreSize * 5.0) * glowScale;
  const ambientAlpha = clamp((glowIntensity / 25) * 0.58, 0.22, 0.85);
  const mediumAlpha = clamp((glowIntensity / 25) * 0.18, 0.06, 0.35);
  const scaleX = Math.max(0.05, Math.hypot(baseMatrix.a, baseMatrix.b) * sx * resize);
  const pad = Math.max(64, (ambientBlurPx * 3.0) / (scaleX * resolution));
  const textBounds = {
    left: left - pad,
    top: top - pad,
    width: right - left + pad * 2,
    height: bottom - top + (lines.length - 1) * leading + pad * 2
  };

  const applyDash = ctx => {
    if (!dashSpec) return;
    const perim = Math.max(80, doc.fontSize * 3.8);
    const span = clamp(dashSpec.revealEnd - dashSpec.revealStart, 0, 1);
    const dashLen = span * perim;
    const gapLen = Math.max(1, perim - dashLen);
    const evoShift = ((dashSpec.evolution || 0) / 360) * perim;
    ctx.setLineDash([dashLen, gapLen]);
    ctx.lineDashOffset = -(dashSpec.revealStart * perim + evoShift);
  };

  const drawGlowPass = (lineWidth, alpha, blurPx) => {
    const down = blurPx >= 12 ? 0.25 : blurPx >= 4 ? 0.5 : 1;
    const gw = Math.max(16, Math.ceil(width * down));
    const gh = Math.max(16, Math.ceil(height * down));
    const glowSurf = take(gw, gh);
    glowSurf.setTransform(new DOMMatrix().scale(gw / width, gh / height).multiply(targetMatrix));
    glowSurf.translate(originX + motion.x, originY + motion.y);
    glowSurf.scale(sx * resize, sy * resize);
    glowSurf.font = `${doc.fauxItalic ? 'italic ' : ''}${doc.fauxBold ? 'bold ' : ''}${doc.fontSize}px "${doc.font}"`;
    glowSurf.letterSpacing = (doc.fontSize * (doc.tracking || 0) / 1000) + 'px';
    glowSurf.textAlign = doc.justification === '7414' ? 'right' : doc.justification === '7415' ? 'center' : 'left';
    glowSurf.textBaseline = 'alphabetic';
    glowSurf.lineJoin = 'round';
    glowSurf.lineCap = 'round';
    glowSurf.strokeStyle = rgba(glowColor, alpha);
    glowSurf.lineWidth = lineWidth;
    applyDash(glowSurf);
    lines.forEach((line, i) => glowSurf.strokeText(line, 0, i * leading));
    glowSurf.setLineDash([]);
    glowSurf.resetTransform();

    if (down < 1) {
      const blurSurf = take(gw, gh);
      blurSurf.filter = `blur(${blurPx * down}px)`;
      blurSurf.drawImage(glowSurf.canvas, 0, 0);
      blurSurf.filter = 'none';
      release(glowSurf);
      surface.drawImage(blurSurf.canvas, 0, 0, width, height);
      release(blurSurf);
    } else {
      surface.save();
      surface.filter = `blur(${blurPx}px)`;
      surface.drawImage(glowSurf.canvas, 0, 0);
      surface.filter = 'none';
      surface.restore();
      release(glowSurf);
    }
  };

  // Two-pass AE Saber glow: wide ambient bloom (fills letter interiors evenly) + subtle medium bridge
  drawGlowPass(Math.max(6.0, coreSize * 5.0), ambientAlpha, ambientBlurPx);
  drawGlowPass(Math.max(2.5, coreSize * 2.4), mediumAlpha, mediumBlurPx);

  // Crisp Saber inner core: 86% white + 14% glowColor -> ADBE Invert produces razor-sharp dark contour from AE
  const coreColor = [0, 1, 2].map(i => glowColor[i] * 0.14 + 0.86);
  surface.save();
  surface.setTransform(targetMatrix);
  surface.translate(originX + motion.x, originY + motion.y);
  surface.scale(sx * resize, sy * resize);
  surface.font = `${doc.fauxItalic ? 'italic ' : ''}${doc.fauxBold ? 'bold ' : ''}${doc.fontSize}px "${doc.font}"`;
  surface.letterSpacing = (doc.fontSize * (doc.tracking || 0) / 1000) + 'px';
  surface.textAlign = doc.justification === '7414' ? 'right' : doc.justification === '7415' ? 'center' : 'left';
  surface.textBaseline = 'alphabetic';
  surface.lineJoin = 'round';
  surface.lineCap = 'round';
  surface.strokeStyle = rgba(coreColor, 0.98);
  surface.lineWidth = Math.max(2.0, coreSize * 1.15);
  applyDash(surface);
  lines.forEach((line, i) => surface.strokeText(line, 0, i * leading));
  surface.setLineDash([]);
  surface.restore();

  if (postFx.length) {
    layerEffects(surface, postFx, {
      pixels,
      matrix: targetMatrix,
      sourceSize: [comp.width, comp.height],
      time,
      fps,
      layer: env.layer,
      edit,
      take,
      release
    });
  }

  if (dashSpec) {
    return { surface, textBounds, bakeOffsetX, bakeOffsetY };
  }

  const baked = document.createElement('canvas');
  baked.width = width;
  baked.height = height;
  baked.getContext('2d').drawImage(surface.canvas, 0, 0);
  release(surface);

  return {
    canvas: baked,
    textBounds,
    bakeOffsetX,
    bakeOffsetY,
    originX: originX + motion.x,
    originY: originY + motion.y,
    sx,
    sy,
    resize
  };
}

export function drawSaberLayer(ctx, layer, comp, time, env) {
  const { effects, matrixFor, resolution, take, release, getEdit, applyMask, cache } = env;
  const saberFx = effects.find(fx => fx.match === 'VIDEOCOPILOT LightSaber');
  if (!saberFx) return;

  const fps = comp.fps;
  const coreType = effectValue(saberFx, '0109', time, fps, 1);
  if (coreType !== 3) return;

  const startOffset = clamp(effectValue(saberFx, '0111', time, fps, 0) / 100, 0, 1);
  const endOffset = clamp(effectValue(saberFx, '0008', time, fps, 100) / 100, 0, 1);
  const revealStart = 1 - endOffset;
  const revealEnd = 1 - startOffset;
  if (revealEnd <= revealStart + 1e-4) return;

  const layerIndex = Math.round(effectValue(saberFx, '0132', time, fps, 0)) - 1;
  const target = comp.layers[layerIndex];
  if (!target || target.type !== 'text') return;

  const edit = getEdit(target);
  const glowColor = effectValue(saberFx, '0003', time, fps, [1, 0, 0.94, 1]);
  const glowIntensity = effectValue(saberFx, '0004', time, fps, 25);
  const coreSize = Math.max(1, effectValue(saberFx, '0005', time, fps, 2));
  const evolution = effectValue(saberFx, '0119', time, fps, 0);
  const postFx = effects.filter(fx => fx.match !== 'VIDEOCOPILOT LightSaber');
  const m = matrixFor(target);
  const animating = revealStart > 0.001 || revealEnd < 0.999;

  const outSurf = take(ctx.canvas.width, ctx.canvas.height);
  if (animating) {
    const dyn = renderSaberSurface(target, comp, time, edit, glowColor, glowIntensity, coreSize, postFx, {
      ...env, layer, baseMatrix: m
    }, { revealStart, revealEnd, evolution });
    if (!dyn) {
      release(outSurf);
      return;
    }
    outSurf.drawImage(dyn.surface.canvas, 0, 0);
    release(dyn.surface);
  } else {
    const key = JSON.stringify([
      comp.id, layer.id, resolution,
      edit?.text ?? null, edit?.size ?? null,
      glowColor, glowIntensity, coreSize,
      +m.a.toFixed(4), +m.b.toFixed(4), +m.c.toFixed(4), +m.d.toFixed(4)
    ]);
    let plate = cache.get(key);
    if (!plate) {
      plate = renderSaberSurface(target, comp, time, edit, glowColor, glowIntensity, coreSize, postFx, {
        ...env, layer, baseMatrix: m
      });
      if (!plate) {
        release(outSurf);
        return;
      }
      cache.set(key, plate);
      if (cache.size > 16) cache.delete(cache.keys().next().value);
    }
    const dx = (m.e - plate.bakeOffsetX) * resolution;
    const dy = (m.f - plate.bakeOffsetY) * resolution;
    outSurf.drawImage(plate.canvas, dx, dy);
  }

  applyMask(outSurf, layer);

  ctx.save();
  ctx.globalAlpha = env.alpha;
  ctx.globalCompositeOperation = 'source-over';
  ctx.drawImage(outSurf.canvas, 0, 0);
  ctx.restore();
  release(outSurf);
}
