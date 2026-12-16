import { SequentialVideoDecoder } from './mp4-demuxer.mjs';

export function mediaReady(element, event, ready) {
  if (ready()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(Error('Превышено время ожидания загрузки медиа')), 12000);
    const loaded = () => finish();
    const failed = () => finish(Error('Не удалось декодировать медиафайл'));
    function finish(error) {
      clearTimeout(timer);
      element.removeEventListener(event, loaded);
      element.removeEventListener('error', failed);
      if (error) reject(error);
      else resolve();
    }
    element.addEventListener(event, loaded, { once: true });
    element.addEventListener('error', failed, { once: true });
    if (element.error) failed();
  });
}

export async function loadImage(url) {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

export async function loadVideo(url) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = url;
  await mediaReady(video, 'loadeddata', () => video.readyState >= 2);
  return video;
}

const blobUrlCache = new Map();
function cachedBlobUrl(url) {
  if (!blobUrlCache.has(url)) {
    const req = fetch(url).then(r => {
      if (!r.ok) throw Error('Не удалось загрузить видеофайл');
      return r.blob();
    }).then(blob => URL.createObjectURL(blob));
    blobUrlCache.set(url, req);
    req.catch(() => blobUrlCache.delete(url));
  }
  return blobUrlCache.get(url);
}

export class Media {
  constructor(assets, replacements) {
    this.assets = new Map(assets.map(asset => [asset.id, asset]));
    this.replacements = replacements;
    this.items = new Map();
    this.decoders = new Map();
    this.activeVideo = new Set();
    this.frames = new Map();
    this.preloaded = false;
  }

  beginFrame() {
    this.activeVideo.clear();
  }

  pauseInactive() {
    for (const [key, item] of this.items) {
      if (item.video && !this.activeVideo.has(key)) item.video.pause();
    }
  }

  pause() {
    this.beginFrame();
    this.pauseInactive();
  }

  dispose() {
    for (const item of this.items.values()) {
      item.video?.pause();
      if (item.video) {
        item.video.removeAttribute('src');
        item.video.load();
      }
    }
    this.items.clear();
    for (const entry of this.decoders.values()) {
      entry.decoder?.dispose();
      entry.promise?.then(d => d?.dispose()).catch(() => {});
    }
    this.decoders.clear();
    this.activeVideo.clear();
  }

  async _getDecodedFrame(key, url, timeSec) {
    if (typeof VideoDecoder !== 'function') return null;
    const isMp4 = /\.mp4(?:[?#]|$)/i.test(url) || url.startsWith('data:video/mp4') || url.startsWith('blob:');
    if (!isMp4) return null;
    let entry = this.decoders.get(key);
    if (!entry || entry.url !== url) {
      if (entry) {
        entry.decoder?.dispose();
        entry.promise?.then(d => d?.dispose()).catch(() => {});
      }
      const created = { url, decoder: null, promise: null };
      created.promise = SequentialVideoDecoder.create(url).then(d => {
        if (this.decoders.get(key) !== created) {
          d?.dispose();
          return null;
        }
        created.decoder = d;
        return d;
      });
      this.decoders.set(key, created);
      entry = created;
    }
    const decoder = entry.decoder ?? await entry.promise;
    if (!decoder || decoder.failed) return null;
    return decoder.getFrame(timeSec);
  }

  imageFrame(asset, time, live) {
    const { prefix, count } = asset.sequence;
    const frame = Math.max(0, Math.min(count - 1, Math.floor(time * asset.fps + 1e-6)));
    const path = index => prefix + String(index).padStart(3, '0') + '.png';
    const load = index => {
      const url = path(index);
      if (!this.frames.has(url)) {
        const image = loadImage(url);
        this.frames.set(url, image);
        image.catch(() => this.frames.delete(url));
      }
      return this.frames.get(url);
    };
    const image = load(frame);
    if (live) {
      for (let i = frame + 1; i < Math.min(count, frame + 6); i++) load(i).catch(() => {});
    }
    if (this.frames.size > 128) this.frames.delete(this.frames.keys().next().value);
    return image;
  }

  async preloadAssets(usedAssetLayers) {
    const jobs = [];
    for (const { layer, asset } of usedAssetLayers) {
      if (!asset || asset.kind === 'solid' || asset.kind === 'audio') continue;
      if (asset.sequence && !this.replacements[layer.id] && !this.replacements[asset.id]) {
        for (let i = 0; i < Math.min(asset.sequence.count, 50); i++) {
          const url = asset.sequence.prefix + String(i).padStart(3, '0') + '.png';
          if (!this.frames.has(url)) {
            const p = loadImage(url);
            this.frames.set(url, p);
            p.catch(() => this.frames.delete(url));
          }
          jobs.push(this.frames.get(url).catch(() => {}));
        }
        continue;
      }
      const replacement = this.replacements[layer.id] ?? this.replacements[asset.id];
      const url = replacement?.data ?? asset.url;
      if (!url) continue;
      const isImage = replacement?.data.startsWith('data:image/') ?? asset.kind === 'image';
      const key = isImage && !replacement ? asset.id : layer.id;
      if (!this.items.has(key)) {
        const isStatic = document.documentElement.dataset.hosting === 'static';
        const ready = isImage
          ? loadImage(url)
          : (isStatic && !replacement ? cachedBlobUrl(url).then(loadVideo) : loadVideo(url));
        const item = { url, promise: ready, frame: null };
        this.items.set(key, item);
        const saved = item;
        item.promise.catch(() => { if (this.items.get(key) === saved) this.items.delete(key); });
        jobs.push(item.promise.then(node => { if (!isImage) item.video = node; }).catch(() => {}));
      }
    }
    await Promise.all(jobs);
    this.preloaded = true;
  }

  async get(layer, time, live, placement) {
    const asset = this.assets.get(layer.source?.asset_id);
    if (!asset || asset.kind === 'solid' || asset.kind === 'audio') return null;
    const replacement = this.replacements[layer.id] ?? this.replacements[asset.id];
    if (asset.missing && !replacement) return null;
    if (asset.sequence && !replacement) {
      return { node: await this.imageFrame(asset, time, live), replacement: false };
    }
    const url = replacement?.data ?? asset.url;
    if (!url) return null;
    const isImage = replacement?.data.startsWith('data:image/') ?? asset.kind === 'image';
    const fps = asset.fps || 30;
    const local = Math.max(0, placement?.local ? time : (time - layer.start_s) / layer.stretch);
    const key = isImage && !replacement ? asset.id : layer.id;
    if (!isImage && placement?.sequential) {
      const frameIdx = Math.floor(local * fps + 1e-6);
      const duration = asset.duration_s || 10;
      const at = Math.max(0, Math.min((frameIdx + 0.45) / fps, Math.max(0, duration - 0.002)));
      const decoded = await this._getDecodedFrame(key, url, at);
      if (decoded) return { node: decoded, replacement: Boolean(replacement) };
    }
    let item = this.items.get(key);
    if (!item || item.url !== url) {
      if (item) {
        item.video?.pause();
        item.promise.then(previous => {
          if (typeof HTMLVideoElement !== 'undefined' && previous instanceof HTMLVideoElement) {
            previous.removeAttribute('src');
            previous.load();
          }
        }).catch(() => {});
      }
      const ready = isImage
        ? loadImage(url)
        : (document.documentElement.dataset.hosting === 'static' && !replacement
          ? cachedBlobUrl(url).then(loadVideo)
          : loadVideo(url));
      item = { url, promise: ready, frame: null };
      this.items.set(key, item);
      const saved = item;
      item.promise.catch(() => { if (this.items.get(key) === saved) this.items.delete(key); });
    }
    const node = await item.promise;
    if (!isImage) {
      item.video = node;
      const frame = Math.floor(local * fps + 1e-6);
      const duration = Number.isFinite(node.duration) ? node.duration : (asset.duration_s || 10);
      const at = Math.max(0, Math.min((frame + 0.45) / fps, Math.max(0, duration - 0.002)));
      if (live) {
        this.activeVideo.add(key);
        const rate = 1 / (layer.stretch || 1);
        if (Math.abs(node.playbackRate - rate) > 0.001) node.playbackRate = rate;
        if (!node.seeking && Math.abs(node.currentTime - at) > 0.25) node.currentTime = at;
        if (node.paused && !node.ended && !item.playPending) {
          item.playPending = node.play().catch(() => {}).finally(() => { item.playPending = null; });
        }
        item.frame = null;
      } else if (placement?.scrubbing) {
        node.pause();
        if (!node.seeking && Math.abs(node.currentTime - at) > 0.04) node.currentTime = at;
        item.frame = null;
      } else if (frame !== item.frame) {
        node.pause();
        if (Math.abs(node.currentTime - at) > 0.001 || node.seeking) {
          node.currentTime = at;
          try {
            await mediaReady(node, 'seeked', () => !node.seeking && node.readyState >= 2);
          } catch (error) {
            if (this.items.get(key) === item) this.items.delete(key);
            throw error;
          }
        }
        item.frame = frame;
      }
    }
    return { node, replacement: Boolean(replacement) };
  }
}
