import { clamp, soundTracks } from './animation.mjs';
import { exportBrowserMp4 } from './export-webcodecs.mjs';
import { createIcon } from './icons.mjs';
import { audioAccept, importMedia } from './import-media.mjs';
import { validPaint } from './paint.mjs';
import { loadFonts, StudioRenderer } from './renderer.mjs';

const $ = id => document.getElementById(id);
const canvas = $('screen');
const guideCanvas = $('guide-output');
const baseHref = new URL('./', document.baseURI).href;
const siteUrl = path => new URL(path.replace(/^\/+/, ''), baseHref).href;

async function loadJSON(path) {
  const response = await fetch(siteUrl(path));
  if (!response.ok) throw Error('Не удалось загрузить ' + path);
  return response.json();
}

const searchParams = new URLSearchParams(location.search);
const worker = searchParams.has('worker');
const forcedStatic = searchParams.get('static') === '1';

let serverInfo = { mode: 'static', lan: false, lanUrls: [] };
if (!forcedStatic) {
  try {
    const res = await fetch(siteUrl('api/info'), { signal: AbortSignal.timeout(1200) });
    if (res.ok) serverInfo = await res.json();
  } catch {}
}
const staticSite = serverInfo.mode !== 'local';
if (staticSite) document.documentElement.dataset.hosting = 'static';
else delete document.documentElement.dataset.hosting;

const packsManifest = await loadJSON('packs.json');
const packCache = new Map();

async function loadPack(packId) {
  if (!packCache.has(packId)) {
    const meta = packsManifest.packs.find(p => p.id === packId);
    if (!meta) throw Error('Неизвестный пакет: ' + packId);
    const packRoot = meta.manifest.replace(/\/scenes\.json$/, '/');
    const packUrl = path => siteUrl(packRoot + path.replace(/^\/+/, ''));
    const [scenesData, graph, parity] = await Promise.all([
      loadJSON(meta.manifest),
      loadJSON(meta.project),
      meta.parity ? loadJSON(meta.parity).catch(() => null) : Promise.resolve(null)
    ]);
    await loadFonts(graph.fonts, packUrl);
    packCache.set(packId, { meta, scenes: scenesData.scenes, graph, parity, packUrl });
  }
  return packCache.get(packId);
}

const editsByPack = new Map();
const getPackEdits = packId => {
  if (!editsByPack.has(packId)) editsByPack.set(packId, new Map());
  return editsByPack.get(packId);
};

let pack, scene, renderer, frame = 0, playing = false, loop = true, mute = false;
let selectedTab = 'titles', frameStart = 0, timeStart = 0, playbackToken = 0;
let rendering = false, queuedFrame = null, scrubTimer = null, selectionSeq = 0;
let chapterButtons = [], audioTracks = [];
const previewBackground = '#090b0e';

const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const press = (node, state) => node.setAttribute('aria-pressed', String(state));

function makeButton(label, onClick, className) {
  const b = el('button', label, className);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function makeFieldWrap(label, control) {
  const w = el('label', label);
  w.append(control);
  return w;
}

function makeNumber(val, min, max, stepVal, onChange) {
  const input = el('input');
  Object.assign(input, { type: 'number', value: val, min, max, step: stepVal });
  input.addEventListener('input', () => {
    if (input.validity.valid && Number.isFinite(input.valueAsNumber)) onChange(input.valueAsNumber);
  });
  return input;
}

function colorHex(color) {
  return '#' + color.slice(0, 3).map(c => Math.round(clamp(c, 0, 1) * 255).toString(16).padStart(2, '0')).join('');
}

function parseHex(hex) {
  return [1, 3, 5].map(i => Number.parseInt(hex.slice(i, i + 2), 16) / 255);
}

function makeColor(val, onChange, label) {
  const input = el('input');
  Object.assign(input, { type: 'color', value: colorHex(val) });
  input.setAttribute('aria-label', label);
  input.addEventListener('input', () => onChange(parseHex(input.value)));
  return input;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = el('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function values() {
  const map = getPackEdits(pack.meta.id);
  if (!map.has(scene.id)) map.set(scene.id, Object.create(null));
  return map.get(scene.id);
}

function status(message) {
  if (message) {
    $('status').textContent = message;
    return;
  }
  const hasEdits = Object.keys(values()).length > 0;
  const prefix = hasEdits ? 'Изменено · ' : '';
  if (pack.meta.format === 'tn2109') {
    const info = pack.parity?.[scene.id];
    const extra = info && info.passed === info.checks ? `проверено ${info.passed} точек` : 'превью готово';
    $('status').textContent = prefix + extra;
  } else {
    $('status').textContent = prefix + 'TN2209 готово';
  }
}

function currentSound() {
  const v = values();
  if (pack.meta.format === 'tn2209') {
    if (v.sound) return [{ url: v.sound.data, start: 0, in: 0, out: scene.frames / scene.fps, gain: [1, 1] }];
    return scene.sound ? [{ ...scene.sound, url: pack.packUrl(scene.sound.url) }] : [];
  }
  return soundTracks(pack.graph, renderer.root)
    .filter(t => t.url || v[t.id])
    .map(t => ({ ...t, url: v[t.id]?.data ?? pack.packUrl(t.url) }));
}

function rebuildAudio() {
  for (const { node } of audioTracks) node.pause();
  audioTracks = currentSound().map(track => {
    const node = new Audio(track.url);
    node.preload = 'auto';
    node.muted = mute;
    node.volume = clamp(Math.max(...(track.gain || [1, 1])), 0, 1);
    return { track, node, started: false, playPending: null, blocked: false };
  });
}

function syncAudio(live = playing) {
  const time = frame / scene.fps;
  for (const item of audioTracks) {
    const { track, node } = item;
    if (worker || !live || time < track.in || time >= track.out || (node.duration && time - track.start >= node.duration)) {
      node.pause();
      item.started = false;
      item.blocked = false;
      continue;
    }
    node.muted = mute;
    const offset = Math.max(0, time - track.start);
    if (node.readyState >= 1 && ((!item.started && Math.abs(node.currentTime - offset) > 0.05) || (!node.paused && Math.abs(node.currentTime - offset) > 0.25))) {
      node.currentTime = offset;
      item.started = true;
    }
    if (node.paused && !node.ended && !item.playPending && !item.blocked) {
      item.playPending = node.play().catch(err => {
        if (err?.name === 'NotAllowedError') item.blocked = true;
      }).finally(() => { item.playPending = null; });
    }
  }
}

function updateTransport() {
  $('seek').value = frame;
  const seconds = Math.floor(frame / scene.fps);
  const fpsInt = Math.max(1, Math.round(scene.fps));
  const fMod = frame % fpsInt;
  $('time').textContent = [Math.floor(seconds / 60), seconds % 60, fMod].map(v => String(v).padStart(2, '0')).join(':');
  $('frame').textContent = `Кадр ${frame + 1} / ${scene.frames}`;
  if (pack.meta.format === 'tn2209' && scene.chapters?.length) {
    const active = scene.chapters.findLastIndex(ch => ch.frame <= frame);
    chapterButtons.forEach((btn, i) => btn.setAttribute('aria-current', String(active === i)));
  }
}

let activeRenderPromise = null;

async function runRenderLoop() {
  if (rendering) return activeRenderPromise;
  rendering = true;
  activeRenderPromise = (async () => {
    try {
      while (queuedFrame !== null) {
        const job = queuedFrame;
        queuedFrame = null;
        if (job.renderer !== renderer) continue;
        const guide = guideCanvas.hidden ? null : guideCanvas;
        try {
          await job.renderer.render(job.frame, {
            playing: job.playing,
            resolution: job.resolution,
            scrubbing: job.scrubbing,
            guideCanvas: guide
          });
        } catch (err) {
          if (job.renderer === renderer) status(err.message);
        }
      }
    } finally {
      rendering = false;
      activeRenderPromise = null;
    }
  })();
  return activeRenderPromise;
}

function scheduleDraw(targetFrame, { playing: isLive = playing, resolution = isLive ? 0.5 : 1, scrubbing = false } = {}) {
  if (worker) return;
  queuedFrame = { frame: targetFrame, playing: isLive, resolution, scrubbing, renderer };
  return runRenderLoop();
}

function scheduleInteractiveDraw() {
  clearTimeout(scrubTimer);
  scheduleDraw(frame, { playing: false, resolution: 0.5, scrubbing: true });
  scrubTimer = setTimeout(() => {
    if (!playing) scheduleDraw(frame, { playing: false, resolution: 1, scrubbing: false });
  }, 160);
}

function pause() {
  playing = false;
  playbackToken++;
  renderer?.media.pause();
  for (const item of audioTracks) {
    item.node.pause();
    item.started = false;
  }
  $('play').dataset.playing = 'false';
  $('play').setAttribute('aria-label', 'Воспроизвести');
}

function seek(next, { highRes = true } = {}) {
  pause();
  clearTimeout(scrubTimer);
  frame = clamp(Math.round(next), 0, scene.frames - 1);
  updateTransport();
  if (highRes) {
    scheduleDraw(frame, { playing: false, resolution: 1, scrubbing: false });
  } else {
    scheduleDraw(frame, { playing: false, resolution: 0.5, scrubbing: true });
    scrubTimer = setTimeout(() => {
      if (!playing) scheduleDraw(frame, { playing: false, resolution: 1, scrubbing: false });
    }, 140);
  }
}

function tick(now, token) {
  if (!playing || token !== playbackToken) return;
  const next = Math.max(0, frameStart + Math.floor((now - timeStart) * scene.fps / 1000));
  if (next >= scene.frames && !loop) {
    seek(scene.frames - 1);
    return;
  }
  const mod = next % scene.frames;
  if (mod !== frame) {
    frame = mod;
    updateTransport();
    syncAudio(true);
    if (!rendering) scheduleDraw(frame, { playing: true, resolution: 0.5 });
  }
  requestAnimationFrame(t => tick(t, token));
}

function togglePlay() {
  if (!renderer) return;
  if (playing) {
    seek(frame, { highRes: true });
    return;
  }
  clearTimeout(scrubTimer);
  for (const item of audioTracks) item.blocked = false;
  if (frame >= scene.frames - 1) frame = 0;
  playing = true;
  const token = ++playbackToken;
  frameStart = frame;
  timeStart = performance.now();
  $('play').dataset.playing = 'true';
  $('play').setAttribute('aria-label', 'Пауза');
  syncAudio(true);
  scheduleDraw(frame, { playing: true, resolution: 0.5 });
  requestAnimationFrame(t => tick(t, token));
}

// --- Inspector Rendering ---
const gradientDefault = {
  angle: 90,
  stops: [{ offset: 0, color: [0.95, 0.96, 1] }, { offset: 1, color: [0.22, 0.38, 0.65] }]
};

function tn2209Mutate(titleId, change) {
  const prev = values()[titleId] ?? {};
  const src = scene.titles.find(t => t.id === titleId);
  const updated = { ...prev, ...change };
  if (updated.text === src?.text) delete updated.text;
  if (updated.size === src?.size) delete updated.size;
  if (updated.paint === undefined) delete updated.paint;
  if (!updated.x) delete updated.x;
  if (!updated.y) delete updated.y;
  if (Object.keys(updated).length) values()[titleId] = updated;
  else delete values()[titleId];
  status();
  if (src && Math.abs(frame - src.preview) > (src.section === 'Opening' ? 17 : 6)) {
    seek(src.preview, { highRes: false });
  } else if (titleId === 'transition' && frame > 100) {
    seek(25, { highRes: false });
  } else {
    scheduleInteractiveDraw();
  }
}

function renderPaintPanel(container, current, onCommit, allowDefault = false) {
  container.replaceChildren();
  const mode = current ? (Array.isArray(current) ? 'solid' : 'gradient') : 'authored';
  const select = el('select');
  select.setAttribute('aria-label', 'Режим цвета');
  const opts = allowDefault
    ? [['authored', 'По умолчанию'], ['solid', 'Сплошной'], ['gradient', 'Градиент']]
    : [['solid', 'Сплошной'], ['gradient', 'Градиент']];
  for (const [id, label] of opts) {
    const o = el('option', label);
    o.value = id;
    select.append(o);
  }
  select.value = mode;
  select.addEventListener('change', () => {
    const first = Array.isArray(current) ? current : (current?.stops?.[0]?.color ?? [1, 1, 1]);
    const next = select.value === 'solid'
      ? first
      : select.value === 'gradient'
        ? (allowDefault ? structuredClone(gradientDefault) : { angle: 0, stops: [{ offset: 0, color: first }, { offset: 1, color: first.map(c => c > 0.5 ? c * 0.5 : c + 0.45) }] })
        : undefined;
    onCommit(next, true);
  });

  const row = el('div', null, 'paint-row');
  row.append(makeFieldWrap('Цвет', select));
  if (mode === 'solid') row.append(makeColor(current, next => onCommit(next, false), 'Выбор цвета'));
  container.append(row);
  if (mode !== 'gradient') return;

  container.append(makeFieldWrap('Угол (°)', makeNumber(current.angle, 0, 360, 1, angle => {
    current.angle = angle;
    onCommit(current, false);
  })));

  current.stops.forEach((stop, idx) => {
    const sRow = el('div', null, 'stop');
    sRow.append(
      makeColor(stop.color, c => { stop.color = c; onCommit(current, false); }, `Точка ${idx + 1}`),
      makeFieldWrap('%', makeNumber(Math.round(stop.offset * 100), 0, 100, 1, pct => {
        stop.offset = pct / 100;
        onCommit(current, false);
      }))
    );
    const del = makeButton('', () => {
      current.stops.splice(idx, 1);
      onCommit(current, true);
    }, 'icon-btn');
    del.setAttribute('aria-label', 'Удалить цвет');
    del.append(createIcon('trash'));
    del.disabled = current.stops.length <= 2;
    sRow.append(del);
    container.append(sRow);
  });

  const add = makeButton('', () => {
    const sorted = [...current.stops].sort((a, b) => a.offset - b.offset);
    let left = sorted[0], right = sorted[1], maxGap = -1;
    for (let i = 1; i < sorted.length; i++) {
      const gap = sorted[i].offset - sorted[i - 1].offset;
      if (gap > maxGap) { maxGap = gap; left = sorted[i - 1]; right = sorted[i]; }
    }
    current.stops.push({
      offset: (left.offset + right.offset) / 2,
      color: left.color.map((c, i) => (c + right.color[i]) / 2)
    });
    onCommit(current, true);
  });
  add.append(createIcon('plus'), el('span', 'Добавить цвет'));
  add.disabled = current.stops.length >= 32;
  container.append(add);
}

function tn2109Params(targetScene = scene, targetPack = pack) {
  if (targetScene.role !== 'intro') return targetScene.params || [];
  return (targetScene.params || []).flatMap(param => {
    if (param.type !== 'text') return [param];
    const comp = targetPack.graph.compositions.find(c => c.id === param.target.comp_id);
    const layer = comp.layers.find(l => l.id === param.target.layer_id);
    const doc = layer.properties[param.target.group].properties.find(p => p.index === param.target.property[0]).static;
    const fields = [param, { id: param.id + '.fontSize', label: param.label + ' · Размер (px)', type: 'font-size', default: doc.fontSize }];
    const hasFill = layer.properties['ADBE Effect Parade']?.properties?.some(fx => fx.match === 'ADBE Fill' && fx.enabled);
    if (!hasFill) fields.push({ id: param.id + '.paint', label: param.label + ' · Цвет текста', type: 'color', default: doc.fillColor ?? [1, 1, 1] });
    return fields;
  });
}

function makeMediaDropCard(key, label, subtitle, accept, previewFrame, kind) {
  const card = el('section', null, 'media-card');
  const upload = el('input');
  Object.assign(upload, { type: 'file', accept, hidden: true });
  const handleFile = async file => {
    if (!file) return;
    const activeScene = scene;
    const activeValues = values();
    status((kind === 'sound' || kind === 'audio' ? 'Извлекаю аудио из ' : 'Читаю ') + file.name + '…');
    try {
      const endpoint = staticSite ? null : siteUrl('api/audio');
      const replacement = await importMedia(file, kind, activeScene.frames / activeScene.fps, endpoint);
      if (scene !== activeScene) return;
      activeValues[key] = replacement;
      if (kind === 'sound' || kind === 'audio') rebuildAudio();
      renderFields();
      if (previewFrame != null) seek(previewFrame);
      else scheduleDraw(frame, { playing: false, resolution: 1 });
      status();
    } catch (err) {
      if (scene === activeScene) status(err.message);
    }
  };
  upload.addEventListener('change', () => { const f = upload.files[0]; upload.value = ''; handleFile(f); });

  const drop = el('label', null, 'drop-slot');
  drop.append(createIcon(values()[key] ? 'rotate-ccw' : 'upload'), el('span', values()[key] ? 'Заменить файл' : 'Выбрать или перетащить файл'));
  drop.setAttribute('role', 'button');
  drop.tabIndex = 0;
  drop.addEventListener('click', () => upload.click());
  drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); upload.click(); } });
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.dataset.drag = 'true'; });
  drop.addEventListener('dragleave', () => { delete drop.dataset.drag; });
  drop.addEventListener('drop', e => { e.preventDefault(); delete drop.dataset.drag; handleFile(e.dataTransfer.files[0]); });

  const actions = el('div', null, 'media-actions');
  actions.append(drop, upload);
  if (values()[key]) {
    const revert = makeButton('', () => {
      delete values()[key];
      if (kind === 'sound' || kind === 'audio') rebuildAudio();
      renderFields();
      scheduleDraw(frame, { playing: false, resolution: 1 });
      status();
    });
    revert.append(createIcon('rotate-ccw'), el('span', 'Вернуть оригинал'));
    actions.append(revert);
  }
  card.append(el('strong', label), el('p', values()[key]?.name || subtitle), actions);
  return card;
}

function renderFields() {
  const container = $('fields');
  container.replaceChildren();
  press($('titles-tab'), selectedTab === 'titles');
  press($('media-tab'), selectedTab === 'media');

  if (pack.meta.format === 'tn2209') {
    if (selectedTab === 'titles') {
      let lastSection = '';
      const sectionLabels = {
        Opening: 'Начало интро',
        Closing: 'Финал интро',
        'Earth shot 1': 'Earth shot 1',
        'Earth shot 2': 'Earth shot 2'
      };
      for (const title of scene.titles) {
        if (title.section !== lastSection) {
          container.append(el('h3', sectionLabels[title.section] ?? title.section, 'field-section'));
          lastSection = title.section;
        }
        const card = el('section', null, 'title-card');
        const ta = el('textarea');
        ta.value = values()[title.id]?.text ?? title.text;
        ta.maxLength = 500;
        ta.spellcheck = false;
        ta.addEventListener('input', () => tn2209Mutate(title.id, { text: ta.value }));

        const meta = el('div', null, 'title-meta');
        meta.append(makeFieldWrap('Размер (px)', makeNumber(values()[title.id]?.size ?? title.size, 1, 1200, 1, s => tn2209Mutate(title.id, { size: s }))));

        const paintPanel = el('div', null, 'paint-panel');
        const refreshPaint = (next, rerender) => {
          tn2209Mutate(title.id, { paint: next });
          if (rerender) renderPaintPanel(paintPanel, values()[title.id]?.paint, refreshPaint, true);
        };
        renderPaintPanel(paintPanel, values()[title.id]?.paint, refreshPaint, true);

        const pos = el('details', null, 'title-position');
        const coords = el('div', null, 'title-meta');
        for (const axis of ['x', 'y']) {
          coords.append(makeFieldWrap(axis.toUpperCase() + ' (px)', makeNumber(values()[title.id]?.[axis] ?? 0, -1920, 1920, 1, off => tn2209Mutate(title.id, { [axis]: off }))));
        }
        pos.append(el('summary', 'Смещение позиции'), coords);
        card.append(makeFieldWrap(title.label, ta), meta, paintPanel, pos);
        container.append(card);
      }
      const themeCard = el('section', null, 'title-card');
      themeCard.append(el('h3', 'Акценты переходов', 'field-section'));
      const tPanel = el('div', null, 'paint-panel');
      const refreshTheme = (next, rerender) => {
        tn2209Mutate('transition', { paint: next });
        if (rerender) renderPaintPanel(tPanel, values().transition?.paint, refreshTheme, true);
      };
      renderPaintPanel(tPanel, values().transition?.paint, refreshTheme, true);
      themeCard.append(tPanel);
      container.append(themeCard);
    } else {
      for (const slot of scene.slots) {
        const accept = slot.kind === 'logo' ? 'image/*,.svg' : 'image/*,video/*';
        container.append(makeMediaDropCard(slot.id, slot.label, slot.name, accept, slot.preview, slot.kind ?? 'visuals'));
      }
      container.append(makeMediaDropCard('sound', 'Звуковая дорожка', 'Аудио или извлечь из видео', audioAccept, null, 'sound'));
    }
    return;
  }

  // TN2109 inspector
  const params = tn2109Params();
  if (selectedTab === 'titles') {
    const items = params.filter(p => ['text', 'font-size', 'color'].includes(p.type));
    if (!items.length) {
      container.append(el('p', 'В этой сцене нет текстовых или цветовых настроек.', 'empty'));
      return;
    }
    for (const p of items) {
      const card = el('section', null, 'title-card');
      if (p.type === 'text') {
        const ta = el('textarea');
        ta.value = (values()[p.id] ?? p.default).replace(/\r/g, '\n');
        ta.rows = Math.max(1, p.line_count || 1);
        ta.addEventListener('input', () => {
          values()[p.id] = ta.value.replace(/\n/g, '\r');
          status();
          scheduleInteractiveDraw();
        });
        card.append(makeFieldWrap(p.label, ta));
      } else if (p.type === 'font-size') {
        card.append(makeFieldWrap(p.label, makeNumber(values()[p.id] ?? Number(p.default.toFixed(2)), 1, 400, 'any', n => {
          values()[p.id] = n;
          status();
          scheduleInteractiveDraw();
        })));
      } else if (p.type === 'color') {
        const panel = el('div', null, 'paint-panel');
        const refreshColor = (next, rerender) => {
          values()[p.id] = next;
          status();
          scheduleInteractiveDraw();
          if (rerender) renderPaintPanel(panel, values()[p.id] ?? p.default, refreshColor, false);
        };
        card.append(el('label', p.label));
        renderPaintPanel(panel, values()[p.id] ?? p.default, refreshColor, false);
        card.append(panel);
      }
      container.append(card);
    }
  } else {
    const items = params.filter(p => ['video', 'image', 'audio'].includes(p.type));
    if (!items.length) {
      container.append(el('p', 'В этой сцене нет медиа-слотов.', 'empty'));
      return;
    }
    for (const p of items) {
      const accept = p.type === 'audio' ? audioAccept : p.type === 'image' ? 'image/*' : 'video/*,image/*';
      container.append(makeMediaDropCard(p.id, p.label, p.missing ? 'Исходник отсутствует' : 'Оригинальный файл', accept, null, p.type));
    }
  }
}

function renderScenesList() {
  const container = $('scenes');
  container.replaceChildren();
  const makeCard = item => {
    const btn = makeButton('', () => selectScene(item.id), 'edition');
    btn.setAttribute('aria-current', String(scene?.id === item.id));
    if (item.accent) btn.style.setProperty('--tone', item.accent);
    if (item.poster) {
      const img = el('img');
      img.src = pack.packUrl(item.poster);
      img.alt = '';
      img.loading = 'lazy';
      btn.append(img);
    } else {
      btn.append(el('div', null, 'thumb-empty'));
    }
    const row = el('div');
    const sec = Math.round(item.frames / item.fps) + ' с';
    row.append(el('i'), el('span', item.title), el('small', sec));
    btn.append(row);
    return btn;
  };

  if (pack.meta.format === 'tn2209') {
    $('edition-count').textContent = String(pack.scenes.length);
    for (const item of pack.scenes) container.append(makeCard(item));
  } else {
    const intros = pack.scenes.filter(s => s.role === 'intro');
    const markers = pack.scenes.filter(s => s.role === 'marker');
    $('edition-count').textContent = String(intros.length);
    for (const item of intros) container.append(makeCard(item));
    if (markers.length) {
      const details = el('details', null, 'markers-group');
      details.open = scene?.role === 'marker';
      details.append(el('summary', `Плашки-маркеры (${markers.length})`));
      const list = el('div', null, 'markers-list');
      for (const item of markers) list.append(makeCard(item));
      details.append(list);
      container.append(details);
    }
  }
}

async function selectScene(id) {
  const next = pack.scenes.find(s => s.id === id);
  if (!next) throw Error('Сцена не найдена: ' + id);
  const seq = ++selectionSeq;
  pause();
  clearTimeout(scrubTimer);
  queuedFrame = null;
  if (activeRenderPromise) await activeRenderPromise.catch(() => {});
  if (seq !== selectionSeq) return;
  status('Загрузка сцены ' + next.title + '…');

  const descriptor = next.ir ? await loadJSON(pack.meta.manifest.replace(/scenes\.json$/, '') + next.ir.replace(/^\/+/, '')) : null;
  if (seq !== selectionSeq) return;

  renderer?.dispose();
  scene = next;
  renderer = new StudioRenderer({
    format: pack.meta.format,
    graph: pack.graph,
    scene,
    descriptor,
    canvas,
    values: values(),
    resolveUrl: pack.packUrl
  });

  $('guides').hidden = true;
  guideCanvas.hidden = true;
  $('stage').classList.remove('show-guides');
  press($('safe'), false);

  frame = worker ? 0 : (scene.poster_frame ?? (scene.titles?.[0]?.preview ?? 26));
  frame = clamp(frame, 0, scene.frames - 1);
  if (scene.accent) document.documentElement.style.setProperty('--accent', scene.accent);
  else document.documentElement.style.setProperty('--accent', '#80b3ff');

  $('scene-title').textContent = scene.title;
  $('scene-detail').textContent = `${scene.name} · ${scene.width} × ${scene.height} · ${Number(scene.fps.toFixed(2))} fps`;
  $('seek').max = scene.frames - 1;
  guideCanvas.width = scene.width;
  guideCanvas.height = scene.height;

  // Authored guides for TN2109
  const authored = $('authored-guides');
  authored.replaceChildren();
  for (const g of (scene.guides || [])) {
    if (g.positionType !== 14412) continue;
    const horiz = g.orientationType === 14212;
    const line = el('span', null, 'authored-guide ' + (horiz ? 'horizontal' : 'vertical'));
    line.style[horiz ? 'top' : 'left'] = `${100 * g.position / (horiz ? scene.height : scene.width)}%`;
    line.style.setProperty('--guide-color', colorHex(g.color));
    authored.append(line);
  }

  // Chapters / Markers
  const chapBox = $('chapters');
  chapBox.replaceChildren();
  if (pack.meta.format === 'tn2209' && scene.chapters?.length) {
    chapterButtons = scene.chapters.map((ch, idx) => {
      const b = makeButton(ch.label.trim(), () => seek(ch.frame));
      b.style.flex = String((scene.chapters[idx + 1]?.frame ?? scene.frames) - ch.frame);
      return b;
    });
    chapBox.append(...chapterButtons);
  } else if (scene.markers?.length) {
    chapterButtons = scene.markers
      .filter(m => m.t_frames >= 0 && m.t_frames < scene.frames)
      .map(m => makeButton(m.value?.comment?.trim() || `Кадр ${Math.round(m.t_frames)}`, () => seek(Math.round(m.t_frames))));
    chapBox.append(...chapterButtons);
  } else {
    chapterButtons = [];
  }

  renderScenesList();
  renderFields();
  rebuildAudio();
  updateTransport();
  status();

  await renderer.preload().catch(() => {});
  if (seq !== selectionSeq) return;
  scheduleDraw(frame, { playing: false, resolution: 1 });
}

async function setPack(packId, initialSceneId = null) {
  pause();
  status(`Загрузка пакета ${packId.toUpperCase()}…`);
  pack = await loadPack(packId);
  for (const btn of document.querySelectorAll('#pack-switch button')) {
    press(btn, btn.dataset.pack === packId);
  }
  const target = initialSceneId && pack.scenes.some(s => s.id === initialSceneId)
    ? initialSceneId
    : pack.scenes[0].id;
  await selectScene(target);
}

function exportSettings() {
  return {
    version: 1,
    pack: pack.meta.id,
    scene: scene.id,
    values: structuredClone(values())
  };
}

async function restorePreset(preset) {
  if (preset?.version !== 1 || !preset.scene || !preset.values || typeof preset.values !== 'object' || Array.isArray(preset.values)) {
    throw Error('Некорректный или неподдерживаемый файл пресета');
  }
  // Support explicit pack OR auto-detect pack from scene ID (handles legacy TN2202 & TN2109 presets)
  let targetPackId = preset.pack ? String(preset.pack).toLowerCase() : null;
  if (targetPackId === 'tn2202') targetPackId = 'tn2209';
  if (!targetPackId) {
    for (const p of packsManifest.packs) {
      const loaded = await loadPack(p.id);
      if (loaded.scenes.some(s => s.id === preset.scene)) {
        targetPackId = p.id;
        break;
      }
    }
  }
  if (!targetPackId) throw Error('Сцена из пресета не найдена ни в одном пакете');

  const targetPack = await loadPack(targetPackId);
  const targetScene = targetPack.scenes.find(s => s.id === preset.scene);
  if (!targetScene) throw Error('Неизвестная сцена в пресете');

  const clean = Object.create(null);
  if (targetPack.meta.format === 'tn2209') {
    if (validPaint(preset.values.transition?.paint)) clean.transition = { paint: preset.values.transition.paint };
    for (const title of targetScene.titles) {
      const item = preset.values[title.id];
      if (!item || typeof item !== 'object') continue;
      const v = {};
      if (typeof item.text === 'string' && item.text.length <= 500) v.text = item.text;
      if (Number.isFinite(item.size) && item.size >= 1 && item.size <= 1200) v.size = item.size;
      if (validPaint(item.paint)) v.paint = item.paint;
      for (const axis of ['x', 'y']) if (Number.isFinite(item[axis]) && Math.abs(item[axis]) <= 1920) v[axis] = item[axis];
      if (Object.keys(v).length) clean[title.id] = v;
    }
    for (const key of [...targetScene.slots.map(s => s.id), 'sound']) {
      const item = preset.values[key];
      if (item && typeof item.name === 'string' && typeof item.data === 'string' && /^data:(image|video|audio)\/[\w.+-]+;base64,/i.test(item.data)) {
        clean[key] = { name: item.name.slice(0, 256), data: item.data };
      }
    }
  } else {
    const allowedParams = tn2109Params(targetScene, targetPack);
    for (const param of allowedParams) {
      if (!Object.hasOwn(preset.values, param.id)) continue;
      const val = preset.values[param.id];
      if (param.type === 'text') {
        if (typeof val !== 'string' || val.length > 500) throw Error('Некорректный текст для «' + param.label + '»');
        clean[param.id] = val;
      } else if (param.type === 'font-size') {
        if (!Number.isFinite(val) || val < 1 || val > 400) throw Error('Некорректный размер шрифта для «' + param.label + '»');
        clean[param.id] = val;
      } else if (param.type === 'color') {
        if (!validPaint(val)) throw Error('Некорректный цвет для «' + param.label + '»');
        clean[param.id] = val;
      } else {
        const mediaMatch = val?.data?.match(/^data:(image|video|audio)\/[\w.+-]+;base64,/i)?.[1];
        const okType = mediaMatch && (mediaMatch === param.type || (param.type === 'video' && mediaMatch === 'image'));
        if (typeof val?.name !== 'string' || !okType) throw Error('Некорректный медиафайл для «' + param.label + '»');
        clean[param.id] = { name: val.name.slice(0, 256), data: val.data };
      }
    }
  }

  getPackEdits(targetPackId).set(targetScene.id, clean);
  if (pack?.meta.id !== targetPackId) await setPack(targetPackId, targetScene.id);
  else await selectScene(targetScene.id);
}

// --- Export Flow ---
const dialog = $('export-dialog');
if (staticSite) {
  document.querySelector('.export-format').hidden = true;
}

$('export').onclick = () => {
  pause();
  $('download').hidden = true;
  $('details').hidden = true;
  $('export-bar').hidden = true;
  $('progress').textContent = staticSite
    ? 'Покадровый офлайн-рендер MP4 прямо в браузере (без пропуска кадров).'
    : 'Полный покадровый экспорт через локальный FFmpeg со звуком.';
  dialog.showModal();
};

$('render').onclick = async () => {
  const btn = $('render');
  const bar = $('export-bar');
  const prog = $('progress');
  const dl = $('download');
  const det = $('details');
  btn.disabled = true;
  dl.hidden = true;
  det.hidden = true;
  bar.hidden = false;
  bar.value = 0;

  const targetScene = scene;
  const targetPack = pack;
  const format = staticSite ? 'mp4' : $('format').value;
  const exportCanvas = document.createElement('canvas');
  const expRenderer = new StudioRenderer({
    format: targetPack.meta.format,
    graph: targetPack.graph,
    scene: targetScene,
    descriptor: renderer.descriptor ?? (targetScene.ir ? await loadJSON(targetPack.meta.manifest.replace(/scenes\.json$/, '') + targetScene.ir.replace(/^\/+/, '')) : null),
    canvas: exportCanvas,
    values: structuredClone(values()),
    resolveUrl: targetPack.packUrl
  });

  try {
    prog.textContent = 'Подготовка медиа…';
    await expRenderer.preload();
    const track = currentSound()[0] ?? null;
    const bg = format === 'mov' ? null : previewBackground;

    if (staticSite) {
      const blob = await exportBrowserMp4({
        renderer: expRenderer,
        scene: targetScene,
        track,
        background: bg,
        onProgress(cur, total) {
          bar.value = Math.round((cur * 100) / total);
          prog.textContent = `Рендер кадра ${cur} из ${total}…`;
        }
      });
      if (dl.href.startsWith('blob:')) URL.revokeObjectURL(dl.href);
      dl.href = URL.createObjectURL(blob);
      const ext = blob.type.startsWith('video/mp4') ? '.mp4' : '.webm';
      dl.download = `${targetPack.meta.id}-${targetScene.slug || targetScene.name}${ext}`;
      dl.hidden = false;
      prog.textContent = 'Готово! Нажмите «Скачать видео».';
    } else {
      const startRes = await fetch(siteUrl('api/export/session'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          format,
          raw: true,
          width: targetScene.width,
          height: targetScene.height,
          fps: targetScene.fps,
          frames: targetScene.frames,
          sceneName: `${targetPack.meta.id}-${targetScene.slug || targetScene.name}`,
          packId: targetPack.meta.id,
          sound: track ? { ...track, data: track.url.startsWith('data:') ? track.url : undefined } : null
        })
      });
      const sess = await startRes.json();
      if (!startRes.ok) throw Error(sess.error || 'Не удалось запустить экспорт');

      const useRaw = sess.raw === true;
      const exportCtx = expRenderer.ctx;
      const toPng = c => new Promise(resolve => c.toBlob(resolve, 'image/png'));
      let inFlight = Promise.resolve();
      let lastUiUpdate = 0;
      for (let f = 0; f < targetScene.frames; f++) {
        await expRenderer.render(f, { playing: false, resolution: 1, background: bg, sequential: true });
        const payload = useRaw
          ? new Uint8Array(exportCtx.getImageData(0, 0, targetScene.width, targetScene.height).data.buffer)
          : await toPng(exportCanvas);
        // Wait for previous frame upload before starting next so FFmpeg receives frames in strict order
        // while still overlapping frame f+1 render with frame f HTTP/FFmpeg encode
        await inFlight;
        inFlight = fetch(siteUrl(`api/export/${sess.id}/frame`), {
          method: 'POST',
          headers: { 'Content-Type': useRaw ? 'application/octet-stream' : 'image/png' },
          body: payload
        }).then(fRes => {
          if (!fRes.ok) throw Error('Ошибка передачи кадра ' + f);
        });
        const now = performance.now();
        if (now - lastUiUpdate > 60 || f === targetScene.frames - 1) {
          lastUiUpdate = now;
          bar.value = Math.round(((f + 1) * 100) / targetScene.frames);
          prog.textContent = `Рендер кадра ${f + 1} из ${targetScene.frames}…`;
        }
      }
      await inFlight;

      prog.textContent = 'Сборка видео в FFmpeg…';
      await fetch(siteUrl(`api/export/${sess.id}/finish`), { method: 'POST' });
      let job;
      while (true) {
        job = await (await fetch(siteUrl(`api/export/${sess.id}`))).json();
        if (job.state === 'done' || job.state === 'failed') break;
        await new Promise(r => setTimeout(r, 250));
      }
      if (job.state !== 'done') throw Error(job.message || 'Ошибка кодирования');
      dl.href = siteUrl(job.download);
      dl.hidden = false;
      if (job.metadata) { det.href = siteUrl(job.metadata); det.hidden = false; }
      prog.textContent = 'Экспорт готов!';
    }
  } catch (err) {
    prog.textContent = 'Ошибка: ' + err.message;
  } finally {
    expRenderer.dispose();
    btn.disabled = false;
  }
};

// --- Event Wiring ---
for (const btn of document.querySelectorAll('#pack-switch button')) {
  btn.addEventListener('click', () => {
    if (btn.dataset.pack !== pack?.meta.id) {
      setPack(btn.dataset.pack).catch(err => status(err.message));
    }
  });
}

if (serverInfo.lanUrls?.length) {
  const badge = $('lan-badge');
  const lanUrl = serverInfo.lanUrls[0];
  badge.hidden = false;
  badge.replaceChildren(createIcon('smartphone'), el('span', 'Телефон: ' + lanUrl));
  badge.onclick = async () => {
    try {
      await navigator.clipboard.writeText(lanUrl);
      status('Ссылка для телефона скопирована: ' + lanUrl);
    } catch {
      status('Откройте на телефоне: ' + lanUrl);
    }
  };
}

$('play').onclick = togglePlay;
$('prev').onclick = () => seek(frame - 1);
$('next').onclick = () => seek(frame + 1);
$('seek').oninput = e => seek(Number(e.target.value), { highRes: false });
$('loop').onclick = () => { loop = !loop; press($('loop'), loop); };
$('mute').onclick = () => {
  mute = !mute;
  for (const item of audioTracks) item.blocked = false;
  syncAudio();
  press($('mute'), mute);
};
$('safe').onclick = () => {
  const show = $('guides').hidden;
  $('guides').hidden = !show;
  if (pack.meta.format === 'tn2109') {
    guideCanvas.hidden = !show;
    $('stage').classList.toggle('show-guides', show);
    scheduleDraw(frame, { playing: false, resolution: 1 });
  }
  press($('safe'), show);
};

for (const tab of ['titles', 'media']) {
  $(tab + '-tab').onclick = () => { selectedTab = tab; renderFields(); };
}

$('reset').onclick = () => {
  getPackEdits(pack.meta.id).set(scene.id, Object.create(null));
  selectScene(scene.id).catch(err => status(err.message));
};

$('save').onclick = () => {
  const name = `${pack.meta.id}-${scene.slug || scene.name}.json`;
  downloadBlob(new Blob([JSON.stringify(exportSettings(), null, 2) + '\n'], { type: 'application/json' }), name);
};

$('import').onclick = () => $('preset-file').click();
$('preset-file').onchange = async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try { await restorePreset(JSON.parse(await file.text())); }
  catch (err) { status(err.message); }
};

$('png').onclick = async () => {
  pause();
  queuedFrame = null;
  if (activeRenderPromise) await activeRenderPromise.catch(() => {});
  try {
    await renderer.render(frame, { playing: false, resolution: 1 });
    canvas.toBlob(blob => {
      if (blob) downloadBlob(blob, `${pack.meta.id}-${scene.slug || scene.name}-${String(frame + 1).padStart(4, '0')}.png`);
    }, 'image/png');
  } catch (err) { status(err.message); }
};

window.addEventListener('keydown', e => {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target?.tagName)) return;
  if (e.key === ' ') { e.preventDefault(); togglePlay(); }
  if (e.key === 'ArrowLeft') seek(frame - 1);
  if (e.key === 'ArrowRight') seek(frame + 1);
});

const initialPack = searchParams.get('pack') || packsManifest.defaultPack || 'tn2209';
await setPack(initialPack, searchParams.get('scene'));

const studioApi = {
  setPack: id => setPack(id),
  select: id => selectScene(id),
  restore: preset => restorePreset(preset),
  settings: () => exportSettings(),
  get pack() { return pack?.meta.id; },
  get scene() { return scene; },
  get sound() { return currentSound(); },
  get frame() { return frame; },
  async renderFrame(index) {
    pause();
    queuedFrame = null;
    if (activeRenderPromise) await activeRenderPromise.catch(() => {});
    frame = index;
    updateTransport();
    await renderer.render(index, {
      playing: false,
      resolution: 1,
      background: searchParams.get('worker') === 'opaque' ? previewBackground : null
    });
    return canvas.toDataURL('image/png');
  }
};
window.tnStudio = studioApi;
window.tn2109 = studioApi;
window.tn2209 = studioApi;
