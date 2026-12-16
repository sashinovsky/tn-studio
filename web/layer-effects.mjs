import { clamp, deg, prop } from './animation.mjs';
import { paintStyle } from './paint.mjs';

const rgba = (color, opacity = 1) =>
  `rgba(${color.slice(0, 3).map(v => Math.round(clamp(v, 0, 1) * 255)).join(',')},${clamp(opacity, 0, 1)})`;

const identityCurveCache = new WeakMap();
export function isIdentityCurve(curve) {
  if (!curve?.channels) return true;
  if (identityCurveCache.has(curve)) return identityCurveCache.get(curve);
  const { rgb, red, green, blue, alpha } = curve.channels;
  let id = true;
  for (const ch of [rgb, red, green, blue, alpha]) {
    const lu = ch?.lookup;
    if (!lu) continue;
    for (let i = 0; i < lu.length; i++) {
      if (Math.abs(lu[i] - i / 255) > 1 / 512) {
        id = false;
        break;
      }
    }
    if (!id) break;
  }
  identityCurveCache.set(curve, id);
  return id;
}

export const effectValue = (effect, suffix, time, fps, fallback) =>
  prop(effect, effect.match + '-' + suffix, time, fps, fallback);

export function linearWipeAmount(fx, time, fps) {
  return effectValue(fx, '0001', time, fps, 0);
}

const vertex = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
  uv = vec2(p.x, 1.0 - p.y);
}`;

const fragment = `#version 300 es
precision highp float;
uniform sampler2D source;
uniform sampler2D curve;
uniform vec2 uvScale;
uniform vec3 shadows;
uniform vec3 mids;
uniform vec3 lights;
uniform float mixOriginal;
uniform int operation;
in vec2 uv;
out vec4 color;
float luma(vec3 rgb) { return dot(rgb, vec3(0.299, 0.587, 0.114)); }
int entry(float value) { return int(floor(value * 255.0 + 0.5)); }
void main() {
  vec4 c = texture(source, uv * uvScale);
  vec3 rgb = c.rgb;
  float alpha = c.a;
  if (operation == 1) {
    rgb = vec3(
      texelFetch(curve, ivec2(entry(c.r), 0), 0).r,
      texelFetch(curve, ivec2(entry(c.g), 0), 0).g,
      texelFetch(curve, ivec2(entry(c.b), 0), 0).b
    );
    alpha = c.a > 0.0 ? texelFetch(curve, ivec2(entry(c.a), 0), 0).a : 0.0;
  } else if (operation == 2) {
    float level = luma(c.rgb) * 2.0;
    rgb = level > 1.0 ? mix(mids, lights, level - 1.0) : mix(shadows, mids, level);
  } else if (operation == 3) {
    rgb = 1.0 - c.rgb;
  } else if (operation == 4) {
    alpha *= luma(c.rgb);
    rgb = vec3(1.0);
  } else if (operation == 5) {
    rgb = mix(shadows, lights, luma(c.rgb));
  }
  color = vec4(mix(rgb, c.rgb, mixOriginal), alpha);
}`;

export class PixelEffects {
  constructor(initialWidth = 1920, initialHeight = 1920) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = initialWidth;
    this.canvas.height = initialHeight;
    const gl = this.gl = this.canvas.getContext('webgl2', {
      alpha: true, antialias: false, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: false
    });
    if (!gl) throw Error('WebGL2 требуется для рендера цветовых эффектов');
    const compile = (type, source) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
      return shader;
    };
    const program = this.program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, vertex));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    this.locs = {
      source: gl.getUniformLocation(program, 'source'),
      curve: gl.getUniformLocation(program, 'curve'),
      uvScale: gl.getUniformLocation(program, 'uvScale'),
      shadows: gl.getUniformLocation(program, 'shadows'),
      mids: gl.getUniformLocation(program, 'mids'),
      lights: gl.getUniformLocation(program, 'lights'),
      mixOriginal: gl.getUniformLocation(program, 'mixOriginal'),
      operation: gl.getUniformLocation(program, 'operation')
    };
    this.source = this.texture(0);
    this.lut = this.texture(1);
    gl.uniform1i(this.locs.source, 0);
    gl.uniform1i(this.locs.curve, 1);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    this.curves = new WeakMap();
    this.emptyLut = new Uint8Array(1024);
    this.texW = initialWidth;
    this.texH = initialHeight;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.source);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, this.texW, this.texH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  }

  texture(unit) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  table(curve) {
    if (!this.curves.has(curve)) {
      const { rgb, red, green, blue, alpha } = curve.channels;
      const levels = new Uint8ClampedArray(1024);
      for (let i = 0; i < 256; i++) {
        for (const [offset, channel] of [red, green, blue].entries()) {
          levels[i * 4 + offset] = rgb.lookup[Math.round(clamp(channel.lookup[i], 0, 1) * 255)] * 255;
        }
        levels[i * 4 + 3] = alpha.lookup[i] * 255;
      }
      this.curves.set(curve, levels);
    }
    return this.curves.get(curve);
  }

  apply(ctx, op, colors, blend = 0, curve = null) {
    if (op === 1 && isIdentityCurve(curve)) return;
    const { width, height } = ctx.canvas;
    const gl = this.gl;
    // Grow-only WebGL2 canvas & source texture to prevent expensive GPU swapchain/texture reallocations
    if (width > this.canvas.width || height > this.canvas.height) {
      this.canvas.width = Math.max(this.canvas.width, width);
      this.canvas.height = Math.max(this.canvas.height, height);
    }
    gl.viewport(0, 0, width, height);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.source);
    if (width > this.texW || height > this.texH) {
      this.texW = Math.max(this.texW, width);
      this.texH = Math.max(this.texH, height);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, this.texW, this.texH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, ctx.canvas);
    gl.uniform2f(this.locs.uvScale, width / this.texW, height / this.texH);
    if (op === 1 && curve !== this.previousCurve) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.lut);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.table(curve));
      this.previousCurve = curve;
      this.initialized = true;
    } else if (op !== 1 && !this.initialized) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.lut);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.emptyLut);
      this.previousCurve = null;
      this.initialized = true;
    }
    gl.uniform1i(this.locs.operation, op);
    gl.uniform1f(this.locs.mixOriginal, clamp(blend, 0, 1));
    if (colors) {
      gl.uniform3fv(this.locs.shadows, colors[0].slice(0, 3));
      gl.uniform3fv(this.locs.mids, colors[1].slice(0, 3));
      gl.uniform3fv(this.locs.lights, colors[2].slice(0, 3));
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(this.canvas, 0, this.canvas.height - height, width, height, 0, 0, width, height);
  }
}

function coverTransformed(ctx, matrix, style) {
  if (Math.abs(matrix.a * matrix.d - matrix.b * matrix.c) < 1e-9) return;
  const inv = matrix.inverse();
  const w = ctx.canvas.width, h = ctx.canvas.height;
  const corners = [[0, 0], [w, 0], [0, h], [w, h]].map(([x, y]) => inv.transformPoint({ x, y }));
  const xs = corners.map(p => p.x), ys = corners.map(p => p.y);
  ctx.setTransform(matrix);
  ctx.fillStyle = style;
  ctx.fillRect(Math.min(...xs) - 2, Math.min(...ys) - 2, Math.max(...xs) - Math.min(...xs) + 4, Math.max(...ys) - Math.min(...ys) + 4);
  ctx.resetTransform();
}

function wipe(ctx, matrix, w, h, amount, angle, feather) {
  if (amount <= 0) return;
  if (amount >= 100) {
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    return;
  }
  const radians = angle * deg;
  const dx = Math.sin(radians), dy = -Math.cos(radians);
  const span = Math.abs(dx * w) + Math.abs(dy * h);
  const center = (amount / 100 - .5) * (span + feather);
  const x = w / 2 + dx * center, y = h / 2 + dy * center;
  const half = Math.max(feather / 2, .001);
  ctx.save();
  ctx.setTransform(matrix);
  const ramp = ctx.createLinearGradient(x - dx * half, y - dy * half, x + dx * half, y + dy * half);
  ramp.addColorStop(0, 'transparent');
  ramp.addColorStop(1, 'white');
  ctx.globalCompositeOperation = 'destination-in';
  coverTransformed(ctx, matrix, ramp);
  ctx.restore();
}

export function layerEffects(ctx, effects, env) {
  const { pixels, matrix, sourceSize, time, fps, layer, edit, theme, take, release } = env;
  const [w, h] = sourceSize;
  const scale = Math.hypot(matrix.a, matrix.b) || 1;
  for (const fx of effects) {
    const get = (suffix, fallback) => effectValue(fx, suffix, time, fps, fallback);
    if (fx.match === 'ADBE Linear Wipe') {
      const amount = get('0001', 0);
      if (amount > 0) wipe(ctx, matrix, w, h, amount, get('0002', 0), get('0003', 0));
    } else if (fx.match === 'ADBE Fill' && layer.type !== 'text') {
      ctx.save();
      ctx.globalCompositeOperation = 'source-in';
      ctx.globalAlpha = get('0005', 1);
      const paint = edit?.paint ?? env.fillOverride;
      const [bx, by, bw, bh] = env.paintBounds ?? [0, 0, w, h];
      coverTransformed(ctx, matrix, paint ? paintStyle(ctx, paint, 1, bx, by, bw, bh) : rgba(get('0002', [1, 1, 1])));
      ctx.restore();
    } else if (fx.match === 'ADBE Ramp') {
      const [x, y] = get('0001', [0, 0]), [ex, ey] = get('0003', [w, h]);
      const first = get('0002', [0, 0, 0]), last = get('0004', [1, 1, 1]);
      const paint = layer.name.startsWith('displace-end-map') && theme;
      const source = take(ctx.canvas.width, ctx.canvas.height);
      source.drawImage(ctx.canvas, 0, 0);
      ctx.save();
      ctx.globalCompositeOperation = 'source-in';
      ctx.setTransform(matrix);
      const gradient = get('0005', 1) !== 2
        ? ctx.createLinearGradient(x, y, ex, ey)
        : ctx.createRadialGradient(x, y, 0, x, y, Math.hypot(ex - x, ey - y));
      gradient.addColorStop(0, rgba(first));
      gradient.addColorStop(1, rgba(last));
      coverTransformed(ctx, matrix, paint ? paintStyle(ctx, paint, 1, 0, 0, w, h) : gradient);
      ctx.globalCompositeOperation = 'source-atop';
      ctx.globalAlpha = clamp(get('0007', 0) / 100, 0, 1);
      ctx.drawImage(source.canvas, 0, 0);
      ctx.restore();
      release(source);
    } else if (fx.match === 'ADBE CurvesCustom') {
      const curve = get('0001', null);
      if (curve?.channels && !isIdentityCurve(curve)) pixels.apply(ctx, 1, null, 0, curve);
    } else if (fx.match === 'ADBE Tritone') {
      const blend = get('0004', 0) / 100;
      if (blend < 1) pixels.apply(ctx, 2, [get('0003', [0, 0, 0]), get('0002', [.5, .5, .5]), get('0001', [1, 1, 1])], blend);
    } else if (fx.match === 'ADBE Invert') {
      const blend = get('0002', 0) / 100;
      if (blend < 1) pixels.apply(ctx, 3, null, blend);
    } else if (fx.match === 'ADBE Tint') {
      pixels.apply(ctx, 5, [get('0001', [0, 0, 0]), [0, 0, 0], get('0002', [1, 1, 1])], 1 - get('0003', 100) / 100);
    } else {
      let filter = '';
      let blurPx = 0;
      if (fx.match === 'ADBE Gaussian Blur 2') {
        const radius = get('0001', 0) * scale;
        if (radius > .05) { blurPx = radius * .5; filter = `blur(${blurPx}px)`; }
      } else if (fx.match === 'ADBE Box Blur2') {
        const radius = get('0001', 0) * scale;
        if (radius > .05) { blurPx = radius * Math.sqrt(get('0002', 1) / 3); filter = `blur(${blurPx}px)`; }
      } else if (fx.match === 'ADBE Drop Shadow') {
        const a = get('0003', 180) * deg;
        const distance = get('0004', 0) * scale;
        const color = rgba(get('0001', [0, 0, 0]), get('0002', 0) / 255);
        filter = `drop-shadow(${Math.sin(a) * distance}px ${-Math.cos(a) * distance}px ${get('0005', 0) * scale * .5}px ${color})`;
      } else if (fx.match === 'ADBE HUE SATURATION') {
        const hue = get('0004', 0), sat = get('0005', 0), lum = get('0006', 0);
        if (hue || sat || lum) {
          filter = `hue-rotate(${hue}deg) saturate(${Math.max(0, 1 + sat / 100)}) brightness(${Math.max(0, 1 + lum / 100)})`;
        }
      }
      if (!filter) continue;
      const cw = ctx.canvas.width, ch = ctx.canvas.height;
      if (blurPx >= 6 && cw >= 64 && ch >= 64) {
        const down = blurPx >= 14 ? 0.25 : 0.5;
        const bw = Math.max(16, Math.ceil(cw * down));
        const bh = Math.max(16, Math.ceil(ch * down));
        const small = take(bw, bh);
        small.drawImage(ctx.canvas, 0, 0, bw, bh);
        const blurred = take(bw, bh);
        blurred.filter = `blur(${blurPx * down}px)`;
        blurred.drawImage(small.canvas, 0, 0);
        blurred.filter = 'none';
        release(small);
        ctx.clearRect(0, 0, cw, ch);
        ctx.drawImage(blurred.canvas, 0, 0, cw, ch);
        release(blurred);
      } else {
        const copy = take(cw, ch);
        copy.drawImage(ctx.canvas, 0, 0);
        ctx.clearRect(0, 0, cw, ch);
        ctx.filter = filter;
        ctx.drawImage(copy.canvas, 0, 0);
        ctx.filter = 'none';
        release(copy);
      }
    }
  }
}
