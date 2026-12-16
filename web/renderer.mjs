import { active, child, children, clamp, deg, firstNested, layerMatrix, prop, value } from './animation.mjs';
import { effectValue, layerEffects, linearWipeAmount, PixelEffects } from './layer-effects.mjs';
import { loadImage, Media } from './media.mjs';
import { drawSaberLayer } from './saber.mjs';
import { computeTextLayout, drawText, drawVectors, pointText, rgba, sourceTextBounds } from './vectors.mjs';

const blends = {
  5212: 'source-over', 5220: 'lighter', 5222: 'screen',
  NORMAL: 'source-over', ADD: 'lighter', LINEAR_DODGE: 'lighter', MULTIPLY: 'multiply', SCREEN: 'screen',
  DARKEN: 'darken', LIGHTEN: 'lighten', OVERLAY: 'overlay', SOFT_LIGHT: 'soft-light', HARD_LIGHT: 'hard-light',
  COLOR_DODGE: 'color-dodge', COLOR_BURN: 'color-burn', DIFFERENCE: 'difference', EXCLUSION: 'exclusion',
  HUE: 'hue', SATURATION: 'saturation', COLOR: 'color', LUMINOSITY: 'luminosity',
  STENCIL_ALPHA: 'destination-in', STENCIL_LUMA: 'destination-in',
  SILHOUETTE_ALPHA: 'destination-out', SILHOUETTE_LUMA: 'destination-out'
};

const tree = (layer, group) => layer.properties[group];
const at = time => String(Math.round(time * 1e7));
const compKey = (comp, time, guides) => comp.id + '@' + at(time) + (guides ? ':g' : '');
const mediaKey = (layer, time) => layer.id + '@' + at(time);

const effectsCache = new WeakMap();
function getEffects(layer) {
  let list = effectsCache.get(layer);
  if (!list) {
    list = layer.switches.effectsActive === false
      ? []
      : children(tree(layer, 'ADBE Effect Parade')).filter(item => item.enabled);
    effectsCache.set(layer, list);
  }
  return list;
}

const usesSaber = layer => getEffects(layer).some(fx => fx.match === 'VIDEOCOPILOT LightSaber');
const isAdjustment = layer => Boolean(layer.switches.adjustmentLayer || layer.type === 'adjustment');
const isMedia = (layer, asset) => layer.type === 'footage' && asset?.kind !== 'audio';
const composable = (layer, time, includeGuides) =>
  active(layer, time)
  && (includeGuides || !layer.switches.guideLayer)
  && layer.switches.hasVideo !== false
  && !['null', 'camera', 'light'].includes(layer.type);

const loadedFonts = new Set();
export async function loadFonts(fonts, resolveUrl = u => u) {
  const entries = Object.entries(fonts || {}).filter(([name, font]) => font.url && !loadedFonts.has(name));
  await Promise.all(entries.map(async ([name, font]) => {
    const face = await new FontFace(name, `url("${resolveUrl(font.url)}")`).load();
    document.fonts.add(face);
    loadedFonts.add(name);
  }));
}

function canvasContext(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas.getContext('2d', { colorSpace: 'srgb' });
}

function drawMedia(ctx, prepared, width, height) {
  const { node, replacement } = prepared;
  const w = node.displayWidth || node.videoWidth || node.naturalWidth;
  const h = node.displayHeight || node.videoHeight || node.naturalHeight;
  if (!w || !h) return;
  if (!replacement) {
    ctx.drawImage(node, 0, 0, width, height);
    return;
  }
  const ratio = Math.max(width / w, height / h);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  ctx.drawImage(node, (width - w * ratio) / 2, (height - h * ratio) / 2, w * ratio, h * ratio);
  ctx.restore();
}

let sharedPixels = null;
function getPixels() {
  if (!sharedPixels || sharedPixels.gl.isContextLost()) {
    sharedPixels = new PixelEffects(1920, 1920);
  }
  return sharedPixels;
}

export class StudioRenderer {
  constructor({ format, graph, scene, descriptor = null, canvas, values = {}, resolveUrl = u => u }) {
    this.format = format;
    this.scene = scene;
    this.descriptor = descriptor;
    this.values = values;
    this.canvas = canvas;
    canvas.width = scene.width;
    canvas.height = scene.height;
    this.ctx = canvas.getContext('2d', { colorSpace: 'srgb' });

    if (descriptor?.compositions) {
      const ids = new Set(descriptor.compositions);
      this.comps = new Map(graph.compositions.filter(c => ids.has(c.id)).map(c => [c.id, c]));
      this.root = this.comps.get(descriptor.root);
    } else {
      this.comps = new Map(graph.compositions.map(c => [c.id, c]));
      this.root = this.comps.get(scene.root ?? scene.id);
    }

    const assets = graph.assets.map(asset => ({
      ...asset,
      url: asset.url ? resolveUrl(asset.url) : null,
      sequence: asset.sequence ? { ...asset.sequence, prefix: resolveUrl(asset.sequence.prefix) } : null
    }));
    this.media = new Media(assets, values);

    this.colors = new Map();
    if (format === 'tn2109' && scene.params) {
      for (const param of scene.params) {
        if (param.type !== 'color') continue;
        const target = param.target;
        const comp = this.comps.get(target.comp_id);
        const layer = comp?.layers.find(item => item.id === target.layer_id);
        if (!layer) continue;
        const property = target.property.reduce(
          (node, index) => children(node).find(item => item.index === index),
          layer.properties[target.group]
        );
        if (property) this.colors.set(property, param.id);
      }
    }

    this.titleFields = new Map((scene.titles || []).map(title => [title.id, title]));
    this.logoLayers = new Set((scene.slots || []).filter(slot => slot.kind === 'logo').map(slot => slot.id));
    this.logos = new Map();
    this.pool = new Map();
    this.prepared = new Map();
    this.preparing = new Map();
    this.rendered = new Map();
    this.byIdMap = new Map();
    this.saberCache = new Map();
    this.pixels = getPixels();
    this.resolution = 1;

    // Only cache nested comps that are referenced by 2+ layers in the scene graph
    const refCounts = new Map();
    const visited = new Set();
    const countRefs = comp => {
      if (!comp || visited.has(comp.id)) return;
      visited.add(comp.id);
      for (const layer of comp.layers) {
        if (!layer.switches.enabled && !layer.is_matte) continue;
        const cid = layer.source?.comp_id;
        if (!cid || !this.comps.has(cid)) continue;
        refCounts.set(cid, (refCounts.get(cid) || 0) + 1);
        countRefs(this.comps.get(cid));
      }
    };
    countRefs(this.root);
    this.sharedComps = new Set([...refCounts.entries()].filter(([, n]) => n > 1).map(([id]) => id));
  }

  dispose() {
    this.media.dispose();
    this.saberCache.clear();
    for (const list of this.pool.values()) {
      for (const ctx of list) {
        ctx.canvas.width = 0;
        ctx.canvas.height = 0;
      }
    }
    this.pool.clear();
  }

  byId(comp) {
    let map = this.byIdMap.get(comp.id);
    if (!map) {
      map = new Map(comp.layers.map(l => [l.id, l]));
      this.byIdMap.set(comp.id, map);
    }
    return map;
  }

  take = (width, height) => {
    const list = this.pool.get(width + 'x' + height);
    const ctx = list?.pop() ?? canvasContext(width, height);
    ctx.reset();
    return ctx;
  };

  release = ctx => {
    const key = ctx.canvas.width + 'x' + ctx.canvas.height;
    let list = this.pool.get(key);
    if (!list) {
      list = [];
      this.pool.set(key, list);
    }
    if (list.length < 64) {
      list.push(ctx);
    } else {
      ctx.canvas.width = 0;
      ctx.canvas.height = 0;
    }
  };

  override(property) {
    return this.values[this.colors.get(property)];
  }

  sourceTime(layer, time, fps) {
    if (layer.switches.timeRemapEnabled) {
      return value(tree(layer, 'ADBE Time Remapping'), time, fps, (time - layer.start_s) / layer.stretch);
    }
    return (time - layer.start_s) / layer.stretch;
  }

  nestedTime(layer, time, fps, source) {
    const t = this.sourceTime(layer, time, fps);
    if (this.format === 'tn2109') return t;
    return clamp(t, 0, Math.max(0, source.duration_s - 1 / source.fps));
  }

  async preload() {
    const seenComps = new Set();
    const pairs = [];
    const walk = comp => {
      if (!comp || seenComps.has(comp.id)) return;
      seenComps.add(comp.id);
      for (const layer of comp.layers) {
        if (!layer.switches.enabled && !layer.is_matte) continue;
        const src = this.comps.get(layer.source?.comp_id);
        if (src) walk(src);
        const asset = this.media.assets.get(layer.source?.asset_id);
        if (isMedia(layer, asset)) pairs.push({ layer, asset });
      }
    };
    walk(this.root);
    await this.media.preloadAssets(pairs);
    // Warm up WebGL2 shader pipeline and 2D filter pipeline once
    const dummy = this.take(16, 16);
    this.pixels.apply(dummy, 3, null, 0);
    dummy.filter = 'blur(4px) drop-shadow(0px 0px 4px #000)';
    dummy.fillRect(4, 4, 8, 8);
    dummy.filter = 'none';
    this.release(dummy);
  }

  prepare(comp, time, playing, includeGuides, scrubbing = false, sequential = false) {
    const key = compKey(comp, time, includeGuides);
    if (!this.preparing.has(key)) {
      const jobs = [];
      const byId = this.byId(comp);
      for (const layer of comp.layers) {
        if ((!layer.switches.enabled && !layer.is_matte) || !composable(layer, time, includeGuides)) continue;
        if (usesSaber(layer)) continue;

        const stack = getEffects(layer);
        if (stack.some(fx => fx.match === 'ADBE Linear Wipe' && linearWipeAmount(fx, time, comp.fps) >= 100)) {
          continue;
        }

        const src = this.comps.get(layer.source?.comp_id);
        const asset = this.media.assets.get(layer.source?.asset_id);
        const logo = this.logoLayers.has(layer.id) && this.values[layer.id]?.data;

        if (logo) {
          let item = this.logos.get(layer.id);
          if (item?.data !== logo) {
            item = { data: logo, image: loadImage(logo) };
            this.logos.set(layer.id, item);
            item.image.catch(() => { if (this.logos.get(layer.id) === item) this.logos.delete(layer.id); });
          }
          jobs.push(item.image.then(node => this.prepared.set(mediaKey(layer, time), { node, logo: true })));
        } else if (src) {
          jobs.push(this.prepare(src, this.nestedTime(layer, time, comp.fps, src), playing, includeGuides, scrubbing, sequential));
        } else if (isMedia(layer, asset)) {
          if (this.format === 'tn2109' && layer.matte) {
            const matte = byId.get(layer.matte.layer_id);
            if (matte) {
              const scale = prop(tree(matte, 'ADBE Transform Group'), 'ADBE Scale', time, comp.fps, [1, 1]);
              if (!active(matte, time) || !scale[0] || !scale[1]) continue;
            }
          }
          const local = this.sourceTime(layer, time, comp.fps);
          const instance = mediaKey(layer, time);
          const t = this.scene.mediaBindings?.[layer.id] && this.values[layer.id]
            ? Math.max(0, (time - Math.max(layer.in_s, 0)) / layer.stretch)
            : local;
          jobs.push(
            this.media.get(layer, t, playing, { instance, local: true, scrubbing, sequential })
              .then(item => { if (item) this.prepared.set(instance, item); })
          );
        }
      }
      this.preparing.set(key, Promise.all(jobs));
    }
    return this.preparing.get(key);
  }

  plaqueInfo(comp, time) {
    const cacheKey = comp.id + '@' + at(time);
    this._plaqueCache ??= new Map();
    if (this._plaqueCache.has(cacheKey)) return this._plaqueCache.get(cacheKey);
    const mctx = (this._measureCtx ??= canvasContext(16, 16));
    let info = null;

    if (this.format === 'tn2109' && comp.width === 690 && comp.layers.some(l => l.name.startsWith('FULL_LOGOTYPE_TN_PREVIEW'))) {
      const texts = comp.layers.filter(l => l.type === 'text');
      let anyEdited = false;
      let maxActualW = 0;
      const shifts = new Map();
      for (const l of texts) {
        const doc = value(child(tree(l, 'ADBE Text Properties'), 'ADBE Text Document'), time, comp.fps);
        if (!doc) continue;
        const rep = this.values[l.id];
        const fs = this.values[l.id + '.fontSize'];
        if (typeof rep === 'string' || fs) anyEdited = true;
        const base = sourceTextBounds(mctx, doc, doc.text);
        const actual = sourceTextBounds(mctx, doc, rep ?? doc.text);
        const sx = l.text_bounds?.width && base.width ? l.text_bounds.width / base.width : 1;
        const zoom = fs ? fs / doc.fontSize : 1;
        const baseW = base.width * sx;
        const actualW = actual.width * sx * zoom;
        maxActualW = Math.max(maxActualW, actualW);
        if (doc.justification === '7413') shifts.set(l.id, (baseW - Math.min(actualW, 1602)) / 2);
      }
      if (anyEdited) {
        const boxW = clamp(Math.round(maxActualW + 118), 260, 1720);
        info = { kind: 'tn2109', boxW, resize: boxW - comp.width, extraW: Math.max(0, boxW - comp.width), shifts, maxSpan: 1602 };
      }
    } else if (this.format === 'tn2109' && comp.layers.some(l => l.name === 'PosSub')) {
      const fullLayer = comp.layers.find(l => l.source?.comp_id && l.name.startsWith('FULL_LOGOTYPE_TN_'));
      const fullComp = fullLayer && this.comps.get(fullLayer.source.comp_id);
      if (fullComp) {
        const childPlaque = this.plaqueInfo(fullComp, this.nestedTime(fullLayer, time, comp.fps, fullComp));
        if (childPlaque?.resize) {
          const fullScaleX = prop(tree(fullLayer, 'ADBE Transform Group'), 'ADBE Scale', time, comp.fps, [1, 1])[0];
          const scaleParent = fullLayer.parent_id ? comp.layers.find(l => l.id === fullLayer.parent_id) : null;
          const parentScaleX = scaleParent ? prop(tree(scaleParent, 'ADBE Transform Group'), 'ADBE Scale', time, comp.fps, [1, 1])[0] : 1;
          info = {
            kind: 'tn2109-sub',
            localDeltaX: -(childPlaque.resize / 2) * fullScaleX,
            compDeltaX: -(childPlaque.resize / 2) * fullScaleX * parentScaleX
          };
        }
      }
    } else if (this.format === 'tn2209' && comp.layers.some(l => l.name === 'HeaderTitle')) {
      const main = comp.layers.find(l => l.name === 'MainText');
      const region = comp.layers.find(l => l.name === 'RegionText');
      let targetW = 0;
      if (main) {
        const edit = this.values[this.scene.titleBindings?.[main.id] ?? main.id];
        const layout = computeTextLayout(mctx, main, time, comp.fps, edit, null);
        if (layout) {
          const actualW = (layout.right - layout.left) * layout.sx * layout.resize;
          targetW = Math.max(targetW, Math.round(actualW + 103));
        }
      }
      if (region) {
        const edit = this.values[this.scene.titleBindings?.[region.id] ?? region.id];
        const layout = computeTextLayout(mctx, region, time, comp.fps, edit, null);
        if (layout) {
          const actualW = (layout.right - layout.left) * layout.sx * layout.resize;
          targetW = Math.max(targetW, Math.round(actualW + 60));
        }
      }
      if (targetW > 0) {
        targetW = clamp(targetW, 240, 1780);
        info = { kind: 'tn2209', targetW, delta: targetW - 695, maskScale: Math.max(1, targetW / 695) };
      }
    }
    this._plaqueCache.set(cacheKey, info);
    return info;
  }

  matrix(layer, comp, time, matrices, byId) {
    if (!matrices.has(layer.id)) {
      let local = layerMatrix(layer, time, comp.fps);
      const edit = this.values[this.scene.titleBindings?.[layer.id] ?? layer.id];
      if (edit && typeof edit === 'object' && !Array.isArray(edit) && (edit.x || edit.y)) {
        local = new DOMMatrix().translate(edit.x ?? 0, edit.y ?? 0).multiply(local);
      }
      const plaque = this.plaqueInfo(comp, time);
      if (plaque?.kind === 'tn2109-sub' && (layer.name === 'PosSub' || layer.name === 'module')) {
        const dx = layer.parent_id ? plaque.localDeltaX : plaque.compDeltaX;
        local = new DOMMatrix().translate(dx, 0).multiply(local);
      }
      if (plaque?.kind === 'tn2209' && plaque.maskScale > 1
          && (layer.name === 'MaskHeaderTitle' || layer.name === 'MaskHeaderTitle2' || layer.name === 'MaskSaber'
              || layer.name === 'MaskRegionTitle' || layer.name === 'MaskRegionTitle 2')) {
        const anchor = prop(tree(layer, 'ADBE Transform Group'), 'ADBE Anchor Point', time, comp.fps, [0, 0]);
        local = local.translate(anchor[0], anchor[1]).scale(plaque.maskScale, 1).translate(-anchor[0], -anchor[1]);
      }
      const parent = byId.get(layer.parent_id);
      const m = parent ? this.matrix(parent, comp, time, matrices, byId).multiply(local) : local;
      matrices.set(layer.id, m);
    }
    return matrices.get(layer.id);
  }

  insideStyles(surface, layer, time, fps, matrix) {
    const styles = tree(layer, 'ADBE Layer Styles');
    const shadow = child(styles, 'innerShadow/enabled');
    const glow = child(styles, 'innerGlow/enabled');
    if (!shadow?.enabled && !glow?.enabled) return;
    const { width, height } = surface.canvas;
    const negative = this.take(width, height);
    negative.fillStyle = '#fff';
    negative.fillRect(0, 0, width, height);
    negative.globalCompositeOperation = 'destination-out';
    negative.drawImage(surface.canvas, 0, 0);
    const scale = Math.hypot(matrix.a, matrix.b);
    for (const [group, key] of [[shadow, 'innerShadow'], [glow, 'innerGlow']]) {
      if (!group?.enabled) continue;
      const get = (name, fallback) => prop(group, key + '/' + name, time, fps, fallback);
      const radius = get('blur', 0) * scale / 2;
      const angle = get('localLightingAngle', 0) * deg;
      const distance = get('distance', 0) * scale;
      const tint = this.take(width, height);
      tint.filter = `blur(${radius}px)`;
      tint.drawImage(negative.canvas, -Math.cos(angle) * distance, Math.sin(angle) * distance);
      tint.filter = 'none';
      tint.globalCompositeOperation = 'source-in';
      tint.fillStyle = rgba(get('color', [1, 1, 1]), get('opacity', 0) / 100);
      tint.fillRect(0, 0, width, height);
      surface.globalCompositeOperation = 'source-atop';
      surface.drawImage(tint.canvas, 0, 0);
      surface.globalCompositeOperation = 'source-over';
      this.release(tint);
    }
    this.release(negative);
  }

  drawContent(layer, comp, time, ctx, matrix, stack, includeGuides, compMatrix = null) {
    const src = this.comps.get(layer.source?.comp_id);
    const asset = this.media.assets.get(layer.source?.asset_id);
    const edit = this.values[this.scene.titleBindings?.[layer.id] ?? layer.id];
    const dims = [src?.width ?? asset?.w ?? layer.width ?? comp.width, src?.height ?? asset?.h ?? layer.height ?? comp.height];
    const [w, h] = dims;
    const media = this.prepared.get(mediaKey(layer, time));

    // TN2109 Set Channels
    const setup = this.format === 'tn2109' && stack.find(fx => fx.match === 'ADBE Set Channels');
    const channelsFrom = setup && comp.layers[prop(setup, 'ADBE Set Channels-0001', time, comp.fps, 0) - 1];
    const channelMedia = channelsFrom && this.prepared.get(mediaKey(channelsFrom, time));

    ctx.setTransform(matrix);
    if (channelMedia) {
      const stretch = prop(setup, 'ADBE Set Channels-0009', time, comp.fps, 1) === 1;
      if (stretch) ctx.scale(w / channelsFrom.width, h / channelsFrom.height);
      else ctx.translate((w - channelsFrom.width) / 2, (h - channelsFrom.height) / 2);
      if (!('readyState' in channelMedia.node) || channelMedia.node.readyState >= 2) {
        drawMedia(ctx, channelMedia, channelsFrom.width, channelsFrom.height);
      }
    } else if (media?.logo) {
      const image = media.node;
      const ratio = Math.min(w / image.naturalWidth, h / image.naturalHeight);
      const width = image.naturalWidth * ratio, height = image.naturalHeight * ratio;
      ctx.drawImage(image, (w - width) / 2, (h - height) / 2, width, height);
    } else if (src) {
      const nestedTime = this.nestedTime(layer, time, comp.fps, src);
      const nested = this.compose(src, nestedTime, null, includeGuides);
      const plaque = this.plaqueInfo(src, nestedTime);
      const extraW = plaque?.extraW ?? 0;
      ctx.drawImage(nested.canvas, -extraW / 2, 0, src.width + extraW, src.height);
      if (!this.sharedComps.has(src.id)) this.release(nested);
    } else if (layer.type === 'text') {
      if (this.format === 'tn2109') {
        const fillEffect = stack.find(fx => fx.match === 'ADBE Fill');
        const fillOverride = this.override(child(fillEffect, 'ADBE Fill-0002'));
        const plaque = this.plaqueInfo(comp, time);
        const fitBox = comp.width <= 720 && compMatrix
          ? { width: plaque?.boxW ?? comp.width, matrix: compMatrix, maxSpan: plaque?.maxSpan }
          : null;
        pointText(
          ctx, layer, time, comp.fps,
          this.values[layer.id],
          this.values[layer.id + '.fontSize'],
          this.values[layer.id + '.paint'] ?? fillOverride ?? null,
          fitBox
        );
      } else {
        const fill = stack.find(item => item.match === 'ADBE Fill');
        const ink = fill ? effectValue(fill, '0002', time, comp.fps, null)?.slice(0, 3) : null;
        const field = this.titleFields.get(this.scene.titleBindings?.[layer.id] ?? layer.id);
        let anchor;
        if (field?.fitTime != null && (edit?.text !== undefined || edit?.size !== undefined)) {
          const setupM = layerMatrix(layer, field.fitTime, comp.fps);
          const bounds = layer.text_bounds;
          if (bounds && setupM.a > 0 && setupM.d > 0) {
            const left = (16 - setupM.e) / setupM.a;
            const right = (comp.width - 16 - setupM.e) / setupM.a;
            const visibleLeft = Math.max(bounds.left, left);
            const visibleRight = Math.min(bounds.left + bounds.width, right);
            if (visibleRight > visibleLeft) {
              anchor = {
                x: (visibleLeft + visibleRight) / 2, left, right,
                top: (8 - setupM.f) / setupM.d, bottom: (comp.height - 8 - setupM.f) / setupM.d
              };
            }
          }
        }
        drawText(ctx, layer, time, comp.fps, edit, ink, anchor);
      }
    } else if (layer.type === 'shape') {
      let resize = 0;
      let centered = false;
      if (this.format === 'tn2109') {
        const plaque = layer.name.startsWith('FULL_LOGOTYPE_TN_PREVIEW') ? this.plaqueInfo(comp, time) : null;
        if (plaque) {
          resize = plaque.resize;
          centered = true;
        } else {
          const auto = stack.find(fx => fx.match === 'Pseudo/PSE autoREKT 3.2');
          const label = auto && comp.layers.find(item => item.parent_id === layer.id && item.type === 'text');
          const changed = label && this.values[label.id];
          const size = label && this.values[label.id + '.fontSize'];
          if (typeof changed === 'string' || size) {
            const doc = value(child(tree(label, 'ADBE Text Properties'), 'ADBE Text Document'), time, comp.fps);
            const gain = children(auto).find(p => p.name === 'X scale');
            const ratio = value(gain, time, comp.fps, 100) / 100;
            resize = (sourceTextBounds(ctx, doc, changed ?? doc.text).width * (size ? size / doc.fontSize : 1) - sourceTextBounds(ctx, doc, doc.text).width) * ratio;
          }
        }
      } else if (this.format === 'tn2209' && (layer.name === 'HeaderTitle' || layer.name === 'HeaderTitle 2' || layer.name === 'RegionTitle' || layer.name === 'RegionTitle 2')) {
        const plaque = this.plaqueInfo(comp, time);
        if (plaque?.kind === 'tn2209' && plaque.delta) {
          centered = true;
          if (layer.name === 'HeaderTitle 2') {
            const rect = firstNested(tree(layer, 'ADBE Root Vectors Group'), 'ADBE Vector Shape - Rect');
            const animW = rect ? prop(rect, 'ADBE Vector Rect Size', time, comp.fps, [695, 150])[0] : 695;
            resize = plaque.delta * clamp((animW - 240) / (695 - 240), 0, 1);
          } else {
            resize = plaque.delta;
          }
        }
      }
      drawVectors(
        ctx, tree(layer, 'ADBE Root Vectors Group'), time, comp.fps,
        edit?.paint, 0,
        this.format === 'tn2109' ? { get: p => this.override(p) } : null,
        resize,
        centered
      );
    } else if (media && (!('readyState' in media.node) || media.node.readyState >= 2)) {
      drawMedia(ctx, media, w, h);
    } else if (asset?.solid && !setup) {
      ctx.fillStyle = rgba(asset.solid);
      ctx.fillRect(0, 0, w, h);
    }
    ctx.resetTransform();
    return dims;
  }

  applyMasks(ctx, layer, comp, time, matrix) {
    const masks = children(tree(layer, 'ADBE Mask Parade')).filter(mask => mask.enabled !== false && mask.mode !== 'NONE');
    if (masks.length) {
      const mask = this.take(ctx.canvas.width, ctx.canvas.height);
      mask.setTransform(matrix);
      mask.fillStyle = '#fff';
      for (const node of masks) {
        const path = bezierPath(prop(node, 'ADBE Mask Shape', time, comp.fps, null));
        mask.globalCompositeOperation = node.mode === 'SUBTRACT' ? 'destination-out' : 'source-over';
        mask.globalAlpha = prop(node, 'ADBE Mask Opacity', time, comp.fps, 1);
        mask.fill(path);
      }
      ctx.globalCompositeOperation = 'destination-in';
      ctx.drawImage(mask.canvas, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      this.release(mask);
    }
  }

  source(layer, comp, time, ctx, matrix, includeGuides, compMatrix = null) {
    const rawStack = getEffects(layer);
    const dims = this.drawContent(layer, comp, time, ctx, matrix, rawStack, includeGuides, compMatrix);
    const fieldId = this.scene.titleBindings?.[layer.id] ?? layer.id;
    const edit = this.values[fieldId];
    const uploadedLogo = this.prepared.get(mediaKey(layer, time))?.logo;

    let fillOverride = null;
    let paintBounds = null;
    if (this.format === 'tn2109') {
      const fill = rawStack.find(fx => fx.match === 'ADBE Fill');
      if (fill) {
        fillOverride = this.override(child(fill, 'ADBE Fill-0002'));
        if (fillOverride && !Array.isArray(fillOverride) && layer.type === 'shape') {
          const rect = firstNested(tree(layer, 'ADBE Root Vectors Group'), 'ADBE Vector Shape - Rect');
          const gTrans = firstNested(tree(layer, 'ADBE Root Vectors Group'), 'ADBE Vector Transform Group');
          const [rw, rh] = rect ? prop(rect, 'ADBE Vector Rect Size', time, comp.fps, [comp.width, comp.height]) : dims;
          const [cx, cy] = rect ? prop(rect, 'ADBE Vector Rect Position', time, comp.fps, [0, 0]) : [dims[0] / 2, dims[1] / 2];
          const [gx, gy] = gTrans ? prop(gTrans, 'ADBE Vector Position', time, comp.fps, [0, 0]) : [0, 0];
          paintBounds = [gx + cx - rw / 2, gy + cy - rh / 2, rw, rh];
        }
      }
    }

    const stack = rawStack.filter(effect =>
      !(uploadedLogo && effect.match === 'ADBE Fill')
      && !(layer.type === 'text' && edit?.paint && effect.match === 'ADBE CurvesCustom')
      && !(this.format === 'tn2109' && layer.type === 'text' && (this.values[layer.id + '.paint'] || fillOverride) && effect.match === 'ADBE Fill')
    );

    this.applyMasks(ctx, layer, comp, time, matrix);

    if (stack.length) {
      layerEffects(ctx, stack, {
        pixels: this.pixels,
        matrix,
        sourceSize: dims,
        time,
        fps: comp.fps,
        layer,
        edit,
        fillOverride,
        paintBounds,
        theme: this.values.transition?.paint,
        take: this.take,
        release: this.release
      });
    }

    if (this.format === 'tn2109') {
      this.insideStyles(ctx, layer, time, comp.fps, matrix);
    }
  }

  compose(comp, time, backdrop = null, includeGuides = false) {
    const key = compKey(comp, time, includeGuides);
    const cacheable = !backdrop && this.sharedComps.has(comp.id);
    if (cacheable && this.rendered.has(key)) return this.rendered.get(key);
    const plaque = this.plaqueInfo(comp, time);
    const extraW = plaque?.extraW ?? 0;
    const renderW = comp.width + extraW;
    const width = Math.ceil(renderW * this.resolution);
    const height = Math.ceil(comp.height * this.resolution);
    const out = this.take(width, height);
    const projection = new DOMMatrix().scale(width / renderW, height / comp.height).translate(extraW / 2, 0);
    if (cacheable) this.rendered.set(key, out);

    const byId = this.byId(comp);
    const matrices = new Map();
    const matrixFor = layer => {
      const m = this.matrix(layer, comp, time, matrices, byId);
      const shift = plaque?.kind === 'tn2109' ? plaque.shifts.get(layer.id) : 0;
      return shift ? new DOMMatrix().translate(shift, 0).multiply(m) : m;
    };
    const layerMatrixAt = layer => projection.multiply(matrixFor(layer));
    const opacity = layer => clamp(prop(tree(layer, 'ADBE Transform Group'), 'ADBE Opacity', time, comp.fps, 1), 0, 1);

    const applyMatte = (surface, { matte: link }) => {
      if (!link) return;
      const target = byId.get(link.layer_id);
      const matte = this.take(width, height);
      if (target && composable(target, time, includeGuides)) {
        this.source(target, comp, time, matte, layerMatrixAt(target), includeGuides, matrixFor(target));
        if (String(link.mode).startsWith('LUMA')) this.pixels.apply(matte, 4);
      }
      surface.save();
      surface.globalAlpha = target && composable(target, time, includeGuides) ? opacity(target) : 1;
      surface.globalCompositeOperation = String(link.mode).includes('INVERT') ? 'destination-out' : 'destination-in';
      surface.drawImage(matte.canvas, 0, 0);
      surface.restore();
      this.release(matte);
    };

    const anySolo = comp.layers.some(layer => layer.switches.solo);
    const hasSaberSibling = comp.layers.some(usesSaber);

    for (let i = comp.layers.length - 1; i >= 0; i--) {
      const layer = comp.layers[i];
      if (!layer.switches.enabled || (anySolo && !layer.switches.solo) || !composable(layer, time, includeGuides)) continue;
      const alpha = opacity(layer);
      if (!alpha) continue;

      const stack = getEffects(layer);
      if (stack.some(fx => fx.match === 'ADBE Linear Wipe' && linearWipeAmount(fx, time, comp.fps) >= 100)) {
        continue;
      }

      if (usesSaber(layer)) {
        drawSaberLayer(out, layer, comp, time, {
          effects: stack,
          matrixFor,
          projection,
          resolution: this.resolution,
          pixels: this.pixels,
          take: this.take,
          release: this.release,
          cache: this.saberCache,
          alpha,
          getEdit: target => this.values[this.scene.titleBindings?.[target.id] ?? target.id],
          applyMask: (surf, targetLayer) => applyMatte(surf, targetLayer)
        });
        continue;
      }

      const matrix = layerMatrixAt(layer);
      if (Math.abs(matrix.a * matrix.d - matrix.b * matrix.c) < 1e-10) continue;

      const edit = this.values[this.scene.titleBindings?.[layer.id] ?? layer.id];
      const headline = layer.type === 'text' && layer.name === 'MainText' && hasSaberSibling;
      const mode = headline && !edit?.paint ? 'SILHOUETTE_ALPHA' : layer.blend;

      if (isAdjustment(layer)) {
        if (!stack.length) continue;
        const filtered = this.take(width, height);
        if (backdrop) filtered.drawImage(backdrop.canvas, 0, 0);
        filtered.drawImage(out.canvas, 0, 0);
        layerEffects(filtered, stack, {
          pixels: this.pixels, matrix, sourceSize: [comp.width, comp.height],
          time, fps: comp.fps, layer, edit, take: this.take, release: this.release
        });
        const coverage = this.take(width, height);
        this.drawContent(layer, comp, time, coverage, matrix, stack, includeGuides);
        this.applyMasks(coverage, layer, comp, time, matrix);
        applyMatte(coverage, layer);
        if (layer.type === 'text' && edit?.paint) {
          filtered.save();
          filtered.globalCompositeOperation = 'source-atop';
          filtered.globalAlpha = .42;
          filtered.drawImage(coverage.canvas, 0, 0);
          filtered.restore();
        }
        filtered.globalCompositeOperation = 'destination-in';
        filtered.drawImage(coverage.canvas, 0, 0);
        out.globalAlpha = alpha;
        out.globalCompositeOperation = 'source-over';
        out.drawImage(filtered.canvas, 0, 0);
        this.release(coverage);
        this.release(filtered);
        continue;
      }

      const styles = this.format === 'tn2109' ? tree(layer, 'ADBE Layer Styles') : null;
      const dropShadowGroup = styles ? child(styles, 'dropShadow/enabled') : null;
      let styleFilter = 'none';
      if (dropShadowGroup?.enabled) {
        const getDS = (k, fb) => prop(dropShadowGroup, 'dropShadow/' + k, time, comp.fps, fb);
        const dsScale = Math.hypot(matrix.a, matrix.b) || 1;
        const angle = getDS('localLightingAngle', 120) * deg;
        const dist = getDS('distance', 0) * dsScale;
        const col = rgba(getDS('color', [0, 0, 0]), getDS('opacity', 0) / 100);
        styleFilter = `drop-shadow(${-Math.cos(angle) * dist}px ${Math.sin(angle) * dist}px ${getDS('blur', 0) * dsScale / 2}px ${col})`;
      }
      const hasInside = styles && (child(styles, 'innerShadow/enabled')?.enabled || child(styles, 'innerGlow/enabled')?.enabled);
      const hasFillOverride = this.format === 'tn2109' && stack.some(fx => fx.match === 'ADBE Fill');
      const simpleLayer = !layer.matte && !stack.length && !children(tree(layer, 'ADBE Mask Parade')).length && !hasInside && !hasFillOverride && styleFilter === 'none';

      const childComp = this.comps.get(layer.source?.comp_id);
      if (simpleLayer && (mode === 'NORMAL' || mode === 5212) && layer.switches.collapseTransformation
          && childComp?.layers.some(item => item.switches.enabled && isAdjustment(item))) {
        const childWidth = Math.ceil(childComp.width * this.resolution);
        const childHeight = Math.ceil(childComp.height * this.resolution);
        const behind = this.take(childWidth, childHeight);
        behind.setTransform(matrix.scale(childComp.width / childWidth, childComp.height / childHeight).inverse());
        if (backdrop) behind.drawImage(backdrop.canvas, 0, 0);
        behind.drawImage(out.canvas, 0, 0);
        const nestedTime = this.nestedTime(layer, time, comp.fps, childComp);
        const artwork = this.compose(childComp, nestedTime, behind, includeGuides);
        const plaque = this.plaqueInfo(childComp, nestedTime);
        const childExtraW = plaque?.extraW ?? 0;
        out.save();
        out.setTransform(matrix);
        out.globalAlpha = alpha;
        out.globalCompositeOperation = 'source-over';
        out.drawImage(artwork.canvas, -childExtraW / 2, 0, childComp.width + childExtraW, childComp.height);
        out.restore();
        this.release(artwork);
        this.release(behind);
        continue;
      }

      if (simpleLayer && mode !== 'STENCIL_LUMA' && mode !== 'SILHOUETTE_LUMA') {
        out.save();
        out.globalAlpha = alpha;
        out.globalCompositeOperation = headline && !edit?.paint
          ? 'destination-out'
          : headline && edit?.paint ? 'source-atop' : (blends[mode] ?? 'source-over');
        this.drawContent(layer, comp, time, out, matrix, stack, includeGuides, matrixFor(layer));
        out.restore();
        continue;
      }

      const surface = this.take(width, height);
      this.source(layer, comp, time, surface, matrix, includeGuides, matrixFor(layer));
      applyMatte(surface, layer);
      if (mode === 'STENCIL_LUMA' || mode === 'SILHOUETTE_LUMA') this.pixels.apply(surface, 4);
      out.save();
      if (styleFilter !== 'none') out.filter = styleFilter;
      out.globalAlpha = alpha;
      out.globalCompositeOperation = headline && edit?.paint ? 'source-atop' : (blends[mode] ?? 'source-over');
      out.drawImage(surface.canvas, 0, 0);
      out.restore();
      this.release(surface);
    }

    return out;
  }

  async render(frame, { playing = false, resolution = playing ? .5 : 1, guideCanvas = null, background = null, scrubbing = false, sequential = false } = {}) {
    if (!Number.isInteger(frame) || frame < 0 || frame >= this.scene.frames) {
      throw new RangeError('Кадр за пределами диапазона сцены');
    }
    const time = frame / this.scene.fps;
    this.resolution = resolution;
    this.media.beginFrame();
    this.prepared.clear();
    this.preparing.clear();
    this._plaqueCache?.clear();
    try {
      await this.prepare(this.root, time, playing, Boolean(guideCanvas), scrubbing, sequential);
      this.media.pauseInactive();
      const targetW = Math.ceil(this.scene.width * resolution);
      const targetH = Math.ceil(this.scene.height * resolution);
      if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
        this.canvas.width = targetW;
        this.canvas.height = targetH;
      }
      const root = this.compose(this.root, time, null, false);
      this.ctx.reset();
      if (background) {
        this.ctx.fillStyle = background;
        this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
      }
      this.ctx.drawImage(root.canvas, 0, 0, this.canvas.width, this.canvas.height);
      if (!this.sharedComps.has(this.root.id)) this.release(root);
      if (guideCanvas) {
        for (const surface of this.rendered.values()) this.release(surface);
        this.rendered.clear();
        const guideCtx = guideCanvas.getContext('2d', { colorSpace: 'srgb' });
        guideCtx.reset();
        const guideRoot = this.compose(this.root, time, null, true);
        guideCtx.drawImage(guideRoot.canvas, 0, 0, guideCanvas.width, guideCanvas.height);
        if (!this.sharedComps.has(this.root.id)) this.release(guideRoot);
      }
      return this.canvas;
    } finally {
      for (const surface of this.rendered.values()) this.release(surface);
      this.rendered.clear();
    }
  }
}
