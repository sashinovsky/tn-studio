const EPSILON = 1e-7;
export const deg = Math.PI / 180;
export const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
export const children = node => node?.properties ?? [];

const childMaps = new WeakMap();
export function child(node, match) {
  if (!node?.properties?.length) return undefined;
  let map = childMaps.get(node);
  if (!map) {
    map = new Map();
    for (const item of node.properties) {
      if (!map.has(item.match)) map.set(item.match, item);
    }
    childMaps.set(node, map);
  }
  return map.get(match);
}

export const active = (layer, t) => t >= layer.in_s - EPSILON && t < layer.out_s - EPSILON;

function lerp(a, b, p) {
  if (Array.isArray(a)) {
    const out = new Array(a.length);
    for (let i = 0; i < a.length; i++) out[i] = a[i] + (b[i] - a[i]) * p;
    return out;
  }
  return a + (b - a) * p;
}

function sample(table, index) {
  index = clamp(index, 0, table.length - 1);
  const low = Math.floor(index);
  const a = table[low], b = table[Math.min(low + 1, table.length - 1)];
  return typeof a === 'number' || Array.isArray(a) ? lerp(a, b ?? a, index - low) : a;
}

const cubic = (a, b, t) => 3 * (1 - t) ** 2 * t * a + 3 * (1 - t) * t * t * b + t ** 3;

function ease(progress, delta, span, outEase, inEase) {
  if (!delta || !outEase || !inEase) return progress;
  const x1 = outEase.influence, x2 = 1 - inEase.influence;
  let start = 0, end = 1;
  for (let i = 0; i < 18; i++) {
    const middle = (start + end) / 2;
    if (cubic(x1, x2, middle) < progress) start = middle;
    else end = middle;
  }
  return cubic(
    outEase.speed * span / delta * x1,
    1 - inEase.speed * span / delta * (1 - x2),
    (start + end) / 2
  );
}

export function value(propNode, time, fps, fallback = null) {
  if (!propNode) return fallback;
  if (propNode.evaluated?.length) return sample(propNode.evaluated, time * fps) ?? fallback;
  if (propNode.samples?.length) return sample(propNode.samples, time / propNode.sample_step_s - propNode.sample_start) ?? fallback;
  if (!propNode.keys?.length) return propNode.static ?? fallback;
  const keys = propNode.keys;
  let stop = -1;
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].t_s > time + EPSILON) { stop = i; break; }
  }
  if (stop <= 0) return keys[stop === 0 ? 0 : keys.length - 1].value ?? fallback;
  const a = keys[stop - 1], b = keys[stop];
  if (a.out_mode === 'hold' || a.value === null || (typeof a.value === 'object' && !Array.isArray(a.value))) {
    return a.value ?? fallback;
  }
  const span = b.t_s - a.t_s;
  const p = clamp((time - a.t_s) / span, 0, 1);
  if (a.out_mode === 'linear' && b.in_mode === 'linear') return lerp(a.value, b.value, p);
  const apply = (one, two, i) => lerp(one, two, ease(p, two - one, span, a.ease_out?.[i], b.ease_in?.[i]));
  return Array.isArray(a.value) ? a.value.map((one, i) => apply(one, b.value[i], i)) : apply(a.value, b.value, 0);
}

export function prop(group, match, time, fps, fallback) {
  return value(child(group, match), time, fps, fallback);
}

export function firstNested(group, match) {
  for (const node of children(group)) {
    if (node.match === match) return node;
    const result = firstNested(node, match);
    if (result) return result;
  }
}

export function layerMatrix(layer, time, fps) {
  const group = layer.properties['ADBE Transform Group'];
  const val = (name, fallback) => prop(group, 'ADBE ' + name, time, fps, fallback);
  const [ax, ay] = val('Anchor Point', [0, 0]);
  const [x, y] = layer.separated_position ? [val('Position_0', 0), val('Position_1', 0)] : val('Position', [0, 0]);
  const [sx, sy] = val('Scale', [1, 1]);
  return new DOMMatrix().translate(x, y).rotate(val('Rotate Z', 0)).scale(sx, sy).translate(-ax, -ay);
}

export function soundTracks(graph, comp) {
  const assets = new Map(graph.assets.map(asset => [asset.id, asset]));
  return comp.layers.flatMap(layer => {
    const asset = assets.get(layer.source?.asset_id);
    if (asset?.kind !== 'audio' || !layer.switches.audioEnabled || !layer.switches.enabled) return [];
    const [decibelsL, decibelsR] = prop(layer.properties['ADBE Audio Group'], 'ADBE Audio Levels', 0, comp.fps, [0, 0]);
    return [{
      id: asset.id, url: asset.url, start: layer.start_s,
      in: Math.max(0, layer.in_s), out: Math.min(comp.duration_s, layer.out_s),
      gain: [10 ** (decibelsL / 20), 10 ** (decibelsR / 20)]
    }];
  });
}
