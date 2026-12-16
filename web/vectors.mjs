import { child, children, clamp, deg, firstNested, prop, value } from './animation.mjs';
import { paintStyle } from './paint.mjs';

export function bezierPath(shape) {
  const path = new Path2D();
  if (!shape?.vertices?.length) return path;
  const points = shape.vertices;
  const incoming = shape.inTangents ?? shape.in_tangents;
  const outgoing = shape.outTangents ?? shape.out_tangents;
  path.moveTo(...points[0]);
  const count = points.length - (shape.closed ? 0 : 1);
  for (let i = 0; i < count; i++) {
    const next = (i + 1) % points.length;
    const [x, y] = points[i], [nx, ny] = points[next];
    const [a, b] = outgoing?.[i] ?? [0, 0], [c, d] = incoming?.[next] ?? [0, 0];
    if (a || b || c || d) path.bezierCurveTo(x + a, y + b, nx + c, ny + d, nx, ny);
    else path.lineTo(nx, ny);
  }
  if (shape.closed) path.closePath();
  return path;
}

export const rgba = (color, opacity = 1) =>
  `rgba(${color.slice(0, 3).map(v => Math.round(clamp(v, 0, 1) * 255)).join(',')},${clamp(opacity, 0, 1)})`;

function paintGradient(ctx, style, get) {
  const [x, y] = get(style, 'Grad Start Pt', [0, 0]);
  const [ex, ey] = get(style, 'Grad End Pt', [1, 1]);
  const gradient = get(style, 'Grad Type', 1) === 2
    ? ctx.createRadialGradient(x, y, 0, x, y, Math.hypot(ex - x, ey - y))
    : ctx.createLinearGradient(x, y, ex, ey);
  const stops = get(style, 'Grad Colors', null);
  for (const stop of stops?.colors ?? [{ offset: 0, color: [1, 1, 1] }, { offset: 1, color: [0, 0, 0] }]) {
    const opacity = stops?.alpha?.find(item => Math.abs(item.offset - stop.offset) < .0001)?.alpha ?? 1;
    gradient.addColorStop(stop.offset, rgba(stop.color, opacity));
  }
  return gradient;
}

export function drawVectors(ctx, node, time, fps, paint, inheritedRadius = 0, overrides = null, resize = 0, centered = false) {
  const nodes = children(node).filter(item => item.enabled !== false);
  const get = (group, name, fallback) => prop(group, 'ADBE Vector ' + name, time, fps, fallback);
  const radius = get(nodes.find(item => item.match === 'ADBE Vector Filter - RC'), 'RoundCorner Radius', inheritedRadius);
  const combined = new Path2D();
  const fills = nodes.filter(item => item.match.startsWith('ADBE Vector Graphic'));
  let bounds = null;

  for (const shape of nodes) {
    const match = shape.match;
    if (match === 'ADBE Vector Shape - Group') {
      const valueAtTime = get(shape, 'Shape', null);
      combined.addPath(bezierPath(valueAtTime));
      const vertices = valueAtTime?.vertices ?? [];
      if (vertices.length) {
        const xs = vertices.map(point => point[0]), ys = vertices.map(point => point[1]);
        bounds = [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
      }
    } else if (match === 'ADBE Vector Shape - Rect') {
      const [animW, h] = get(shape, 'Rect Size', [0, 0]).map(Math.abs);
      const w = Math.max(0, animW + resize);
      const [x, y] = get(shape, 'Rect Position', [0, 0]);
      if (!w || !h) continue;
      const rounding = clamp(get(shape, 'Rect Roundness', 0) || radius, 0, Math.min(w, h) / 2);
      bounds = [x - w / 2, y - h / 2, w, h];
      combined.roundRect(...bounds, rounding);
    } else if (match === 'ADBE Vector Shape - Ellipse') {
      const [w, h] = get(shape, 'Ellipse Size', [0, 0]).map(Math.abs);
      const [x, y] = get(shape, 'Ellipse Position', [0, 0]);
      if (!w || !h) continue;
      bounds = [x - w / 2, y - h / 2, w, h];
      combined.moveTo(x + w / 2, y);
      combined.ellipse(x, y, w / 2, h / 2, 0, 0, Math.PI * 2);
    }
  }

  for (const style of fills.slice().reverse()) {
    const stroke = style.match.endsWith('Stroke');
    const gradient = style.match.includes('G-');
    const overridePaint = !stroke && overrides?.get(child(style, 'ADBE Vector Fill Color'));
    const color = get(style, (stroke ? 'Stroke' : 'Fill') + ' Color', [1, 1, 1]);
    const opacity = get(style, (stroke ? 'Stroke' : 'Fill') + ' Opacity', 1);
    const activePaint = overridePaint ?? paint;
    const ink = activePaint && bounds
      ? paintStyle(ctx, activePaint, 1, ...bounds)
      : gradient ? paintGradient(ctx, style, get) : rgba(color);
    ctx.save();
    ctx.globalAlpha *= opacity;
    if (stroke) {
      ctx.strokeStyle = ink;
      ctx.lineWidth = get(style, 'Stroke Width', 1);
      ctx.lineJoin = ({ 1: 'miter', 2: 'round', 3: 'bevel' })[get(style, 'Stroke Line Join', 1)];
      if (ctx.lineWidth > 0) ctx.stroke(combined);
    } else {
      ctx.fillStyle = ink;
      const merge = nodes.find(item => item.match === 'ADBE Vector Filter - Merge');
      const mode = get(merge, 'Merge Type', 1);
      const rule = get(style, 'Fill Rule', 1) === 2 || mode === 3 || mode === 5 ? 'evenodd' : 'nonzero';
      ctx.fill(combined, rule);
    }
    ctx.restore();
  }

  for (const group of nodes.slice().reverse()) {
    if (group.match !== 'ADBE Vector Group') continue;
    const transform = child(group, 'ADBE Vector Transform Group');
    const [x, y] = get(transform, 'Position', [0, 0]), [ax, ay] = get(transform, 'Anchor', [0, 0]);
    const [sx, sy] = get(transform, 'Scale', [1, 1]);
    ctx.save();
    ctx.translate(centered ? x : x + resize / 2, y);
    ctx.rotate(get(transform, 'Rotation', 0) * deg);
    ctx.scale(sx, sy);
    ctx.transform(1, 0, -Math.tan(get(transform, 'Skew', 0) * deg), 1, 0, 0);
    ctx.translate(-ax, -ay);
    ctx.globalAlpha *= get(transform, 'Group Opacity', 1);
    drawVectors(ctx, child(group, 'ADBE Vectors Group'), time, fps, paint, radius, overrides, resize, centered);
    ctx.restore();
  }
}

function styleText(ctx, doc) {
  ctx.font = `${doc.fauxItalic ? 'italic ' : ''}${doc.fauxBold ? 'bold ' : ''}${doc.fontSize}px "${doc.font}"`;
  ctx.letterSpacing = (doc.fontSize * (doc.tracking || 0) / 1000) + 'px';
  ctx.textAlign = doc.justification === '7414' ? 'right' : doc.justification === '7415' ? 'center' : 'left';
  ctx.textBaseline = 'alphabetic';
}

function textRuns(doc, text) {
  if (!doc.runs?.length || /[\r\n]/.test(text)) return [{ doc, text, start: 0 }];
  return doc.runs.flatMap((run, index) => {
    const end = index === doc.runs.length - 1 ? text.length : run.end;
    return end > run.start && run.start < text.length
      ? [{ doc: { ...doc, ...run.style }, text: text.slice(run.start, end), start: run.start }]
      : [];
  });
}

export function sourceTextBounds(ctx, doc, text) {
  ctx.save();
  styleText(ctx, doc);
  const lines = text.replace(/\r\n|\r/g, '\n').split('\n');
  const metrics = lines.map(line => ctx.measureText(line));
  let left = Math.min(...metrics.map(m => -m.actualBoundingBoxLeft));
  let top = -metrics[0].actualBoundingBoxAscent;
  let bottom = metrics[0].actualBoundingBoxDescent;
  let width = Math.max(...metrics.map(m => m.actualBoundingBoxLeft + m.actualBoundingBoxRight));
  if (doc.runs?.length && lines.length === 1) {
    let position = 0, right = -Infinity;
    left = Infinity;
    for (const run of textRuns(doc, text)) {
      styleText(ctx, run.doc);
      ctx.textAlign = 'left';
      const metric = ctx.measureText(run.text);
      if (metric.actualBoundingBoxAscent || metric.actualBoundingBoxDescent) {
        left = Math.min(left, position - metric.actualBoundingBoxLeft);
        right = Math.max(right, position + metric.actualBoundingBoxRight);
        top = Math.min(top, -metric.actualBoundingBoxAscent);
        bottom = Math.max(bottom, metric.actualBoundingBoxDescent);
      }
      position += metric.width;
    }
    width = right - left;
  }
  ctx.restore();
  return { left: isFinite(left) ? left : 0, top, width: isFinite(width) ? width : 0, height: bottom - top };
}

export function pointText(ctx, layer, time, fps, replacement, fontSize, paint, fitBox = null) {
  const tree = layer.properties['ADBE Text Properties'];
  const doc = value(child(tree, 'ADBE Text Document'), time, fps);
  if (!doc) return;
  const text = replacement ?? doc.text;
  if (text === '') return;
  const animator = firstNested(tree, 'ADBE Text Position 3D');
  const range = firstNested(tree, 'ADBE Text Percent End');
  const [x, y] = value(animator, time, fps, [0, 0]);
  const [initialX, initialY] = value(animator, Math.max(layer.in_s, 0), fps, [0, 0]);
  const metrics = sourceTextBounds(ctx, doc, doc.text);
  const bounds = layer.text_bounds;
  const sx = bounds?.width && metrics.width ? bounds.width / metrics.width : 1;
  const baseZoom = fontSize ? fontSize / doc.fontSize : 1;
  let zoom = baseZoom;
  const sy = bounds?.height && metrics.height ? bounds.height / metrics.height : 1;
  const actual = (paint || replacement !== undefined || fitBox) ? sourceTextBounds(ctx, doc, text) : metrics;

  let originX = bounds ? (bounds.left - initialX) / sx - metrics.left : 0;
  let originY = bounds ? (bounds.top - initialY) / sy - metrics.top : 0;

  if (fitBox && actual.width > 0) {
    const m = fitBox.matrix;
    const margin = fitBox.margin ?? 52;
    const compScaleX = Math.max(0.05, Math.abs(m.a));
    const compLeft = m.a * (originX * sx + actual.left * sx * zoom) + m.e;
    const maxSpan = fitBox.maxSpan ?? Math.max(120, (fitBox.width - margin) - Math.max(margin, compLeft));
    const compSpan = compScaleX * actual.width * sx * zoom;
    if (compSpan > maxSpan) {
      zoom *= maxSpan / compSpan;
      if (bounds?.height) {
        originY -= (bounds.height * (1 - zoom / baseZoom) * 0.35) / sy;
      }
    }
  }
  const fill = doc.applyFill;
  const stroke = doc.applyStroke && doc.strokeWidth > 0.05;
  const draw = (s, dx, dy) => {
    if (stroke && !doc.strokeOverFill) ctx.strokeText(s, dx, dy);
    if (fill) ctx.fillText(s, dx, dy);
    if (stroke && doc.strokeOverFill) ctx.strokeText(s, dx, dy);
  };
  ctx.save();
  ctx.scale(sx * zoom, sy * zoom);
  styleText(ctx, doc);
  const lines = text.replace(/\r\n|\r/g, '\n').split('\n');
  const leading = doc.autoLeading ? doc.fontSize * 1.2 : doc.leading || doc.fontSize * 1.2;
  const fraction = value(range, time, fps, 100) / 100;
  ctx.fillStyle = paintStyle(ctx, paint ?? doc.fillColor ?? [1, 1, 1], 1,
    originX / zoom + actual.left + x * fraction / (sx * zoom),
    originY / zoom + actual.top + y * fraction / (sy * zoom),
    actual.width, actual.height + (lines.length - 1) * leading);
  ctx.strokeStyle = rgba(doc.strokeColor ?? [0, 0, 0]);
  ctx.lineWidth = doc.strokeWidth ?? 1;

  if (lines.length === 1 && (doc.runs?.length || (fraction > 0 && fraction < 1 && x !== 0))) {
    let offset = 0;
    const runs = textRuns(doc, lines[0]);
    for (const run of runs) {
      styleText(ctx, run.doc);
      ctx.textAlign = 'left';
      if (fraction > 0 && fraction < 1 && x !== 0) {
        Array.from(run.text).forEach((glyph, index) => {
          const amount = clamp(text.length * fraction - run.start - index, 0, 1);
          const left = ctx.measureText(run.text.slice(0, index)).width;
          draw(glyph, originX / zoom + offset + left + x * amount / (sx * zoom), originY / zoom + y * amount / (sy * zoom));
        });
      } else {
        draw(run.text, originX / zoom + offset + x * fraction / (sx * zoom), originY / zoom + y * fraction / (sy * zoom));
      }
      offset += ctx.measureText(run.text).width;
    }
  } else {
    lines.forEach((line, index) =>
      draw(line, originX / zoom + x * fraction / (sx * zoom), originY / zoom + y * fraction / (sy * zoom) + index * leading));
  }
  ctx.restore();
}

function textMotion(tree, time, first, fps) {
  const animators = child(tree, 'ADBE Text Animators');
  const position = firstNested(animators, 'ADBE Text Position 3D');
  const [x, y] = value(position, time, fps, [0, 0]);
  const [initialX, initialY] = value(position, first, fps, [0, 0]);
  const opacity = value(firstNested(animators, 'ADBE Text Opacity'), time, fps, 100) / 100;
  const offset = value(firstNested(animators, 'ADBE Text Percent Offset'), time, fps, 0) / 100;
  const randomize = value(firstNested(animators, 'ADBE Text Randomize Order'), time, fps, 0);
  const seed = value(firstNested(animators, 'ADBE Text Random Seed'), time, fps, 0);
  return { x: x - initialX, y: y - initialY, opacity, offset, randomize, seed };
}

function glyphOrder(count, randomized, seed) {
  const order = Array.from({ length: count }, (_, index) => index);
  if (randomized) {
    let state = (seed + 1) >>> 0;
    for (let i = count - 1; i > 0; i--) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const pick = state % (i + 1);
      [order[i], order[pick]] = [order[pick], order[i]];
    }
  }
  return order;
}

export function computeTextLayout(ctx, layer, time, fps, edit, anchor) {
  const tree = layer.properties['ADBE Text Properties'];
  const doc = value(child(tree, 'ADBE Text Document'), time, fps);
  if (!doc?.fontSize || !doc.font) return null;
  const display = content => {
    if (doc.allCaps || layer.name === 'MainText') return content.toLocaleUpperCase('ru');
    if (layer.name === 'SecondText') return content.toLocaleLowerCase('ru');
    return content;
  };
  const text = display(edit?.text ?? doc.text);
  if (!text) return null;

  const original = display(doc.text).split(/\r\n|\r|\n/)[0];
  const lines = text.split(/\r\n|\r|\n/);
  const rawLeading = doc.autoLeading ? doc.fontSize * 1.2 : doc.leading || doc.fontSize * 1.2;
  const leading = rawLeading < doc.fontSize * 0.8 ? doc.fontSize * 1.15 : rawLeading;
  const motion = textMotion(tree, time, Math.max(0, layer.in_s), fps);

  ctx.save();
  styleText(ctx, doc);
  const base = ctx.measureText(original);
  const bounds = layer.text_bounds;
  const width = base.actualBoundingBoxLeft + base.actualBoundingBoxRight;
  const height = base.actualBoundingBoxAscent + base.actualBoundingBoxDescent;
  const sx = bounds?.width && width ? bounds.width / width : 1;
  const sy = bounds?.height && height ? bounds.height / height : 1;
  const resize = (edit?.size ?? doc.fontSize) / doc.fontSize;
  const x = bounds && width ? bounds.left + base.actualBoundingBoxLeft * sx : 0;
  const y = bounds && height ? bounds.top + base.actualBoundingBoxAscent * sy : 0;
  const textBounds = lines.map(line => ctx.measureText(line));
  const left = Math.min(...textBounds.map(metric => -metric.actualBoundingBoxLeft));
  const right = Math.max(...textBounds.map(metric => metric.actualBoundingBoxRight));
  const top = -Math.max(...textBounds.map(metric => metric.actualBoundingBoxAscent));
  const bottom = Math.max(...textBounds.map(metric => metric.actualBoundingBoxDescent));
  let originX = x, originY = y;
  if (anchor) {
    const scaleX = sx * resize, scaleY = sy * resize;
    const leftmost = anchor.left - left * scaleX, rightmost = anchor.right - right * scaleX;
    const baseline = anchor.x - (left + right) * scaleX / 2;
    originX = leftmost <= rightmost ? clamp(baseline, leftmost, rightmost) : baseline;
    const highest = anchor.top - top * scaleY;
    const lowest = anchor.bottom - (bottom + leading * (lines.length - 1)) * scaleY;
    if (highest <= lowest) originY = clamp(y, highest, lowest);
  }
  ctx.restore();

  return {
    doc, text, lines, leading, motion, sx, sy, resize,
    originX, originY, textBounds, left, right, top, bottom
  };
}

export function drawText(ctx, layer, time, fps, edit, fill, anchor) {
  const layout = computeTextLayout(ctx, layer, time, fps, edit, anchor);
  if (!layout) return;
  const { doc, lines, leading, motion, sx, sy, resize, originX, originY, textBounds, left, right, top, bottom } = layout;
  if (motion.opacity <= 0 && motion.offset <= 0) return;

  ctx.save();
  styleText(ctx, doc);
  ctx.translate(originX + motion.x, originY + motion.y);
  ctx.scale(sx * resize, sy * resize);

  const paint = edit?.paint ?? fill;
  ctx.fillStyle = paintStyle(ctx, paint ?? doc.fillColor?.slice(0, 3) ?? [1, 1, 1], 1,
    left, top, right - left, bottom - top + (lines.length - 1) * leading);
  ctx.strokeStyle = paint ? ctx.fillStyle : rgba(doc.strokeColor ?? [0, 0, 0]);
  ctx.lineWidth = doc.strokeWidth ?? 1;
  const draw = (line, xPos, baseline) => {
    if (doc.applyStroke && !doc.strokeOverFill && ctx.lineWidth > 0) ctx.strokeText(line, xPos, baseline);
    if (doc.applyFill !== false) ctx.fillText(line, xPos, baseline);
    if (doc.applyStroke && doc.strokeOverFill && ctx.lineWidth > 0) ctx.strokeText(line, xPos, baseline);
  };
  const align = ctx.textAlign;
  for (const [i, line] of lines.entries()) {
    const baseline = i * leading;
    if (motion.opacity >= 1 || motion.offset >= 1) {
      draw(line, 0, baseline);
      continue;
    }
    const glyphs = Array.from(line);
    const order = glyphOrder(glyphs.length, motion.randomize, motion.seed);
    const lineW = textBounds[i].width;
    const start = align === 'center' ? -lineW / 2 : align === 'right' ? -lineW : 0;
    const layerOpacity = ctx.globalAlpha;
    ctx.textAlign = 'left';
    let prefix = '';
    for (const [j, glyph] of glyphs.entries()) {
      ctx.globalAlpha = layerOpacity * (motion.opacity + (1 - motion.opacity) * clamp(motion.offset * glyphs.length - order[j], 0, 1));
      draw(glyph, start + ctx.measureText(prefix).width, baseline);
      prefix += glyph;
    }
    ctx.globalAlpha = layerOpacity;
    ctx.textAlign = align;
  }
  ctx.restore();
}
