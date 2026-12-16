// Lightweight ISO BMFF (MP4) video track demuxer + sequential WebCodecs VideoDecoder
// Eliminates 60-120ms/frame HTMLVideoElement random-access seek stalls during offline rendering & export.

function readU32(view, off) { return view.getUint32(off, false); }
function readI32(view, off) { return view.getInt32(off, false); }
function readU16(view, off) { return view.getUint16(off, false); }
function readU64(view, off) {
  return view.getUint32(off, false) * 4294967296 + view.getUint32(off + 4, false);
}
function readType(bytes, off) {
  return String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
}

function iterBoxes(bytes, view, start, end, cb) {
  let off = start;
  while (off + 8 <= end) {
    let size = readU32(view, off);
    const type = readType(bytes, off + 4);
    let header = 8;
    if (size === 1) {
      if (off + 16 > end) break;
      size = readU64(view, off + 8);
      header = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < header || off + size > end) break;
    cb(type, off + header, off + size);
    off += size;
  }
}

function findBox(bytes, view, start, end, target) {
  let found = null;
  iterBoxes(bytes, view, start, end, (type, s, e) => {
    if (!found && type === target) found = { start: s, end: e };
  });
  return found;
}

export function parseMp4VideoTrack(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const moov = findBox(bytes, view, 0, bytes.length, 'moov');
  if (!moov) return null;

  let trackInfo = null;
  iterBoxes(bytes, view, moov.start, moov.end, (type, s, e) => {
    if (trackInfo || type !== 'trak') return;
    const mdia = findBox(bytes, view, s, e, 'mdia');
    if (!mdia) return;
    const hdlr = findBox(bytes, view, mdia.start, mdia.end, 'hdlr');
    if (!hdlr || hdlr.start + 12 > hdlr.end) return;
    if (readType(bytes, hdlr.start + 8) !== 'vide') return;

    const mdhd = findBox(bytes, view, mdia.start, mdia.end, 'mdhd');
    if (!mdhd) return;
    const mdhdVer = bytes[mdhd.start];
    const timescale = mdhdVer === 1
      ? readU32(view, mdhd.start + 20)
      : readU32(view, mdhd.start + 12);
    if (!timescale) return;

    // Optional edit list media_time offset
    let editOffset = 0;
    const edts = findBox(bytes, view, s, e, 'edts');
    if (edts) {
      const elst = findBox(bytes, view, edts.start, edts.end, 'elst');
      if (elst && elst.start + 8 <= elst.end) {
        const ver = bytes[elst.start];
        const count = readU32(view, elst.start + 4);
        let pos = elst.start + 8;
        for (let i = 0; i < count; i++) {
          const mediaTime = ver === 1
            ? (readI32(view, pos + 8) * 4294967296 + readU32(view, pos + 12))
            : readI32(view, pos + 4);
          pos += ver === 1 ? 20 : 12;
          if (mediaTime >= 0) {
            editOffset = mediaTime;
            break;
          }
        }
      }
    }

    const minf = findBox(bytes, view, mdia.start, mdia.end, 'minf');
    const stbl = minf && findBox(bytes, view, minf.start, minf.end, 'stbl');
    if (!stbl) return;

    const stsd = findBox(bytes, view, stbl.start, stbl.end, 'stsd');
    const stts = findBox(bytes, view, stbl.start, stbl.end, 'stts');
    const stsc = findBox(bytes, view, stbl.start, stbl.end, 'stsc');
    const stsz = findBox(bytes, view, stbl.start, stbl.end, 'stsz');
    const stco = findBox(bytes, view, stbl.start, stbl.end, 'stco');
    const co64 = findBox(bytes, view, stbl.start, stbl.end, 'co64');
    const stss = findBox(bytes, view, stbl.start, stbl.end, 'stss');
    const ctts = findBox(bytes, view, stbl.start, stbl.end, 'ctts');
    if (!stsd || !stts || !stsc || !stsz || (!stco && !co64)) return;

    // Parse avc1/avc3 sample entry
    let codec = null, description = null, codedWidth = 0, codedHeight = 0;
    iterBoxes(bytes, view, stsd.start + 8, stsd.end, (entryType, es, ee) => {
      if (codec) return;
      if (entryType !== 'avc1' && entryType !== 'avc3') return;
      if (es + 78 > ee) return;
      codedWidth = readU16(view, es + 24);
      codedHeight = readU16(view, es + 26);
      const avcC = findBox(bytes, view, es + 78, ee, 'avcC');
      if (!avcC || avcC.start + 4 > avcC.end) return;
      description = bytes.slice(avcC.start, avcC.end);
      const hex = b => b.toString(16).padStart(2, '0');
      codec = `avc1.${hex(description[1])}${hex(description[2])}${hex(description[3])}`;
    });
    if (!codec || !description) return;

    // Sample sizes
    const fixedSize = readU32(view, stsz.start + 4);
    const sampleCount = readU32(view, stsz.start + 8);
    if (!sampleCount) return;
    const sizes = new Uint32Array(sampleCount);
    if (fixedSize) {
      sizes.fill(fixedSize);
    } else {
      for (let i = 0; i < sampleCount; i++) sizes[i] = readU32(view, stsz.start + 12 + i * 4);
    }

    // Chunk offsets
    const chunkBox = stco || co64;
    const chunkCount = readU32(view, chunkBox.start + 4);
    const chunkOffsets = new Float64Array(chunkCount);
    for (let i = 0; i < chunkCount; i++) {
      chunkOffsets[i] = stco
        ? readU32(view, chunkBox.start + 8 + i * 4)
        : readU64(view, chunkBox.start + 8 + i * 8);
    }

    // Sample-to-chunk -> byte offset per sample
    const stscCount = readU32(view, stsc.start + 4);
    const stscEntries = [];
    for (let i = 0; i < stscCount; i++) {
      const p = stsc.start + 8 + i * 12;
      stscEntries.push({ firstChunk: readU32(view, p) - 1, perChunk: readU32(view, p + 4) });
    }
    const offsets = new Float64Array(sampleCount);
    let sIdx = 0;
    for (let c = 0; c < chunkCount && sIdx < sampleCount; c++) {
      let entry = stscEntries[0];
      for (let k = stscEntries.length - 1; k >= 0; k--) {
        if (c >= stscEntries[k].firstChunk) { entry = stscEntries[k]; break; }
      }
      let pos = chunkOffsets[c];
      for (let j = 0; j < entry.perChunk && sIdx < sampleCount; j++) {
        offsets[sIdx] = pos;
        pos += sizes[sIdx];
        sIdx++;
      }
    }

    // DTS & durations from stts
    const dts = new Float64Array(sampleCount);
    const durations = new Float64Array(sampleCount);
    const sttsCount = readU32(view, stts.start + 4);
    let curDts = 0, idx = 0;
    for (let i = 0; i < sttsCount && idx < sampleCount; i++) {
      const cnt = readU32(view, stts.start + 8 + i * 8);
      const delta = readU32(view, stts.start + 12 + i * 8);
      for (let j = 0; j < cnt && idx < sampleCount; j++) {
        dts[idx] = curDts;
        durations[idx] = delta;
        curDts += delta;
        idx++;
      }
    }

    // PTS from ctts (if present)
    const pts = new Float64Array(sampleCount);
    let hasBFrames = false;
    if (ctts) {
      const cttsVer = bytes[ctts.start];
      const cttsCount = readU32(view, ctts.start + 4);
      let cIdx = 0;
      for (let i = 0; i < cttsCount && cIdx < sampleCount; i++) {
        const cnt = readU32(view, ctts.start + 8 + i * 8);
        const off = cttsVer === 1
          ? readI32(view, ctts.start + 12 + i * 8)
          : readU32(view, ctts.start + 12 + i * 8);
        if (off !== 0) hasBFrames = true;
        for (let j = 0; j < cnt && cIdx < sampleCount; j++) {
          pts[cIdx] = dts[cIdx] + off;
          cIdx++;
        }
      }
    } else {
      pts.set(dts);
    }

    // Normalize PTS by editOffset (or min PTS) so first displayed frame starts at 0
    let minPts = Infinity;
    for (let i = 0; i < Math.min(sampleCount, 16); i++) {
      if (pts[i] < minPts) minPts = pts[i];
    }
    const basePts = editOffset > 0 ? editOffset : (Number.isFinite(minPts) ? minPts : 0);

    // Keyframes from stss (if absent, all samples are keyframes)
    const isKey = new Uint8Array(sampleCount);
    if (stss) {
      const keyCount = readU32(view, stss.start + 4);
      for (let i = 0; i < keyCount; i++) {
        const k = readU32(view, stss.start + 8 + i * 4) - 1;
        if (k >= 0 && k < sampleCount) isKey[k] = 1;
      }
    } else {
      isKey.fill(1);
    }

    const samples = new Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      const ptsUs = Math.round(((pts[i] - basePts) * 1e6) / timescale);
      const durUs = Math.max(1, Math.round((durations[i] * 1e6) / timescale));
      samples[i] = {
        decodeIdx: i,
        offset: offsets[i],
        size: sizes[i],
        ptsUs,
        durUs,
        key: isKey[i] === 1
      };
    }

    // Build presentation-order index for binary search by time
    const byPts = samples.slice().sort((a, b) => a.ptsUs - b.ptsUs);
    trackInfo = {
      bytes,
      config: { codec, codedWidth, codedHeight, description },
      samples,
      byPts,
      hasBFrames,
      width: codedWidth,
      height: codedHeight
    };
  });

  return trackInfo;
}

const parsedTrackCache = new Map();

function loadParsedTrack(url) {
  if (url.startsWith('data:') || url.startsWith('blob:')) {
    return fetch(url).then(r => r.ok ? r.arrayBuffer() : null).then(buf => buf ? parseMp4VideoTrack(buf) : null).catch(() => null);
  }
  if (!parsedTrackCache.has(url)) {
    const p = fetch(url)
      .then(r => r.ok ? r.arrayBuffer() : null)
      .then(buf => buf ? parseMp4VideoTrack(buf) : null)
      .catch(() => null);
    parsedTrackCache.set(url, p);
    p.then(t => { if (!t && parsedTrackCache.get(url) === p) parsedTrackCache.delete(url); });
    if (parsedTrackCache.size > 24) parsedTrackCache.delete(parsedTrackCache.keys().next().value);
  }
  return parsedTrackCache.get(url);
}

export class SequentialVideoDecoder {
  static async create(url) {
    if (typeof VideoDecoder !== 'function' || typeof EncodedVideoChunk !== 'function') return null;
    try {
      const track = await loadParsedTrack(url);
      if (!track || !track.samples.length) return null;
      const support = await VideoDecoder.isConfigSupported(track.config).catch(() => null);
      if (!support?.supported) return null;
      return new SequentialVideoDecoder(track, support.config);
    } catch {
      return null;
    }
  }

  constructor(track, config) {
    this.track = track;
    this.config = config;
    this.nextDecodeIdx = 0;
    this.highestOutputPtsUs = -Infinity;
    this.targetPtsUs = -Infinity;
    this.frames = new Map(); // ptsUs -> VideoFrame
    this.waiters = [];
    this.decoder = null;
    this.failed = false;
    this.disposed = false;
    this._pending = Promise.resolve();
    this._initDecoder();
  }

  _initDecoder() {
    if (this.decoder && this.decoder.state !== 'closed') {
      try { this.decoder.close(); } catch {}
    }
    this.decoder = new VideoDecoder({
      output: frame => {
        const ts = frame.timestamp;
        if (ts > this.highestOutputPtsUs) this.highestOutputPtsUs = ts;
        if (this.disposed || ts < this.targetPtsUs) {
          frame.close();
          return;
        }
        const prev = this.frames.get(ts);
        if (prev) prev.close();
        this.frames.set(ts, frame);
        this._resolveWaiters();
      },
      error: err => {
        this.failed = true;
        this.lastError = err?.message || String(err);
        this._resolveWaiters();
      }
    });
    this.decoder.configure(this.config);
  }

  _resolveWaiters() {
    if (!this.waiters.length) return;
    const pending = this.waiters;
    this.waiters = [];
    for (const w of pending) w();
  }

  _clearFrames(keepPtsUs = null) {
    for (const [ts, frame] of this.frames) {
      if (ts !== keepPtsUs) {
        frame.close();
        this.frames.delete(ts);
      }
    }
  }

  _pruneOldFrames(currentPtsUs) {
    // Close all frames older than currentPtsUs immediately — Chromium's VideoDecoder
    // has a small hardware VideoFrame pool (~6-8 frames) and stalls if old frames stay open.
    for (const [ts, frame] of this.frames) {
      if (ts < currentPtsUs) {
        frame.close();
        this.frames.delete(ts);
      }
    }
  }

  _findSampleForTime(timeSec) {
    const targetUs = Math.round(timeSec * 1e6);
    const arr = this.track.byPts;
    let lo = 0, hi = arr.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].ptsUs <= targetUs + 1000) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return arr[ans];
  }

  _findKeyframeBefore(decodeIdx) {
    const samples = this.track.samples;
    for (let i = decodeIdx; i >= 0; i--) {
      if (samples[i].key) return i;
    }
    return 0;
  }

  _feedUpTo(targetDecodeIdx) {
    const samples = this.track.samples;
    const bytes = this.track.bytes;
    const limit = Math.min(samples.length - 1, targetDecodeIdx);
    while (this.nextDecodeIdx <= limit && this.decoder.decodeQueueSize < 16) {
      const s = samples[this.nextDecodeIdx++];
      const chunk = new EncodedVideoChunk({
        type: s.key ? 'key' : 'delta',
        timestamp: s.ptsUs,
        duration: s.durUs,
        data: bytes.subarray(s.offset, s.offset + s.size)
      });
      this.decoder.decode(chunk);
    }
  }

  getFrame(timeSec) {
    const run = () => this._getFrameSerial(timeSec);
    const p = this._pending.then(run, run);
    this._pending = p.catch(() => {});
    return p;
  }

  async _getFrameSerial(timeSec) {
    if (this.disposed || this.failed) return null;
    const sample = this._findSampleForTime(timeSec);
    if (!sample) return null;
    this.targetPtsUs = sample.ptsUs;

    const cached = this.frames.get(sample.ptsUs);
    if (cached) {
      this._pruneOldFrames(sample.ptsUs);
      return cached;
    }

    // Only reset if we seeked backward past already-pruned frames, or jumped far forward past a keyframe
    const alreadyPassed = sample.ptsUs <= this.highestOutputPtsUs && !this.frames.has(sample.ptsUs);
    const jumpKey = sample.decodeIdx > this.nextDecodeIdx + 48 ? this._findKeyframeBefore(sample.decodeIdx) : -1;
    if (alreadyPassed || jumpKey > this.nextDecodeIdx) {
      const startKey = alreadyPassed ? this._findKeyframeBefore(sample.decodeIdx) : jumpKey;
      this._clearFrames();
      this.highestOutputPtsUs = -Infinity;
      this._initDecoder();
      this.nextDecodeIdx = startKey;
    }

    // Feed target sample plus small lookahead for B-frame reordering / decoder DPB priming
    this._pruneOldFrames(sample.ptsUs);
    const reorderPad = this.track.hasBFrames ? 6 : 4;
    const feedTarget = Math.min(this.track.samples.length - 1, sample.decodeIdx + reorderPad);
    this._feedUpTo(feedTarget);

    // Wait for target frame to emerge (only flush at EOF so we never invalidate mid-stream GOP state)
    const deadline = performance.now() + 5000;
    while (!this.frames.has(sample.ptsUs) && !this.failed && !this.disposed) {
      if (this.nextDecodeIdx <= feedTarget) {
        this._feedUpTo(feedTarget);
      }
      if (this.nextDecodeIdx >= this.track.samples.length && this.decoder.decodeQueueSize === 0) {
        await this.decoder.flush().catch(() => { this.failed = true; });
        break;
      }
      if (performance.now() > deadline) {
        this.failed = true;
        break;
      }
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 4);
        this.waiters.push(() => { clearTimeout(timer); resolve(); });
      });
      if (!this.frames.has(sample.ptsUs) && this.decoder.decodeQueueSize < 12 && this.nextDecodeIdx < this.track.samples.length) {
        this._feedUpTo(Math.max(feedTarget, this.nextDecodeIdx + 2));
      }
    }

    if (this.failed || this.disposed) return null;
    this._pruneOldFrames(sample.ptsUs);
    const exact = this.frames.get(sample.ptsUs);
    if (exact) return exact;

    // Fallback to closest decoded frame if PTS had minor rounding
    let best = null, bestDiff = Infinity;
    for (const [ts, frame] of this.frames) {
      const d = Math.abs(ts - sample.ptsUs);
      if (d < bestDiff) { bestDiff = d; best = frame; }
    }
    return best;
  }

  dispose() {
    this.disposed = true;
    this._clearFrames();
    this._resolveWaiters();
    if (this.decoder && this.decoder.state !== 'closed') {
      try { this.decoder.close(); } catch {}
    }
    this.decoder = null;
  }
}
