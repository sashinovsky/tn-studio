const enc = new TextEncoder();

function u16(n) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n);
  return b;
}

function u32(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0);
  return b;
}

function concat(...parts) {
  let len = 0;
  for (const p of parts) len += p.byteLength;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    const view = p instanceof Uint8Array ? p : new Uint8Array(p.buffer || p, p.byteOffset || 0, p.byteLength);
    out.set(view, off);
    off += view.byteLength;
  }
  return out;
}

function box(type, ...parts) {
  const payload = concat(...parts);
  return concat(u32(8 + payload.byteLength), enc.encode(type), payload);
}

function fullBox(type, version, flags, ...parts) {
  const head = new Uint8Array(4);
  head[0] = version;
  head[1] = (flags >>> 16) & 0xff;
  head[2] = (flags >>> 8) & 0xff;
  head[3] = flags & 0xff;
  return box(type, head, ...parts);
}

function sttsBox(durations) {
  const runs = [];
  for (const d of durations) {
    const val = Math.max(1, Math.round(d));
    if (runs.length && runs[runs.length - 1].delta === val) runs[runs.length - 1].count++;
    else runs.push({ count: 1, delta: val });
  }
  const body = new Uint8Array(4 + runs.length * 8);
  const view = new DataView(body.buffer);
  view.setUint32(0, runs.length);
  runs.forEach((r, i) => {
    view.setUint32(4 + i * 8, r.count);
    view.setUint32(8 + i * 8, r.delta);
  });
  return fullBox('stts', 0, 0, body);
}

function stssBox(keyframes) {
  const body = new Uint8Array(4 + keyframes.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, keyframes.length);
  keyframes.forEach((idx, i) => view.setUint32(4 + i * 4, idx));
  return fullBox('stss', 0, 0, body);
}

function stscBox() {
  return fullBox('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1));
}

function stszBox(sizes) {
  const body = new Uint8Array(8 + sizes.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, 0);
  view.setUint32(4, sizes.length);
  sizes.forEach((s, i) => view.setUint32(8 + i * 4, s));
  return fullBox('stsz', 0, 0, body);
}

function stcoBox(offsets) {
  const body = new Uint8Array(4 + offsets.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, offsets.length);
  offsets.forEach((o, i) => view.setUint32(4 + i * 4, o >>> 0));
  return fullBox('stco', 0, 0, body);
}

function dinfBox() {
  return box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
}

function esdsBox(ascBytes) {
  const asc = ascBytes?.byteLength ? new Uint8Array(ascBytes) : new Uint8Array([0x11, 0x90]);
  const decSpecific = concat(new Uint8Array([0x05, asc.byteLength]), asc);
  const decConfig = concat(
    new Uint8Array([0x04, 13 + decSpecific.byteLength, 0x40, 0x15, 0x00, 0x18, 0x00]),
    u32(192000), u32(192000), decSpecific
  );
  const slConfig = new Uint8Array([0x06, 0x01, 0x02]);
  const esDesc = concat(
    new Uint8Array([0x03, 3 + decConfig.byteLength + slConfig.byteLength, 0x00, 0x02, 0x00]),
    decConfig, slConfig
  );
  return fullBox('esds', 0, 0, esDesc);
}

export class Mp4Muxer {
  constructor({ width, height, fps, audioSampleRate = 48000, audioChannels = 2 }) {
    this.width = width;
    this.height = height;
    this.fps = fps;
    this.audioSampleRate = audioSampleRate;
    this.audioChannels = audioChannels;
    this.videoSamples = [];
    this.audioSamples = [];
    this.avcC = null;
    this.asc = null;
    this.mdatChunks = [];
    this.mdatOffset = 0;
  }

  addVideoChunk(chunk, meta) {
    if (meta?.decoderConfig?.description && !this.avcC) {
      this.avcC = new Uint8Array(meta.decoderConfig.description);
    }
    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    const offset = this.mdatOffset;
    this.mdatChunks.push(bytes);
    this.mdatOffset += bytes.byteLength;
    this.videoSamples.push({
      offset,
      size: bytes.byteLength,
      duration: Math.max(1, Math.round((chunk.duration || (1e6 / this.fps)) * 90000 / 1e6)),
      key: chunk.type === 'key'
    });
  }

  addAudioChunk(chunk, meta) {
    if (meta?.decoderConfig?.description && !this.asc) {
      this.asc = new Uint8Array(meta.decoderConfig.description);
    }
    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    const offset = this.mdatOffset;
    this.mdatChunks.push(bytes);
    this.mdatOffset += bytes.byteLength;
    this.audioSamples.push({
      offset,
      size: bytes.byteLength,
      duration: Math.max(1, Math.round((chunk.duration || (1024 * 1e6 / this.audioSampleRate)) * this.audioSampleRate / 1e6))
    });
  }

  buildTrack({ id, isVideo, samples, dataBaseOffset }) {
    const timescale = isVideo ? 90000 : this.audioSampleRate;
    const totalMediaDur = samples.reduce((s, x) => s + x.duration, 0);
    const movieDur = Math.round(totalMediaDur * 1000 / timescale);

    const tkhdBody = new Uint8Array(80);
    const tkView = new DataView(tkhdBody.buffer);
    tkView.setUint32(8, id);
    tkView.setUint32(16, movieDur);
    if (!isVideo) tkView.setUint16(32, 0x0100);
    tkView.setUint32(36, 0x00010000);
    tkView.setUint32(52, 0x00010000);
    tkView.setUint32(68, 0x40000000);
    if (isVideo) {
      tkView.setUint32(72, this.width << 16);
      tkView.setUint32(76, this.height << 16);
    }
    const tkhd = fullBox('tkhd', 0, 3, tkhdBody);

    const mdhdBody = new Uint8Array(20);
    const mdView = new DataView(mdhdBody.buffer);
    mdView.setUint32(8, timescale);
    mdView.setUint32(12, totalMediaDur);
    mdView.setUint16(16, 0x55c4);
    const mdhd = fullBox('mdhd', 0, 0, mdhdBody);

    const hdlr = fullBox('hdlr', 0, 0,
      u32(0), enc.encode(isVideo ? 'vide' : 'soun'),
      u32(0), u32(0), u32(0),
      enc.encode((isVideo ? 'VideoHandler' : 'SoundHandler') + '\0')
    );

    const headerBox = isVideo
      ? fullBox('vmhd', 0, 1, new Uint8Array(8))
      : fullBox('smhd', 0, 0, new Uint8Array(4));

    let sampleEntry;
    if (isVideo) {
      const entry = new Uint8Array(78);
      const ev = new DataView(entry.buffer);
      ev.setUint16(6, 1);
      ev.setUint16(24, this.width);
      ev.setUint16(26, this.height);
      ev.setUint32(28, 0x00480000);
      ev.setUint32(32, 0x00480000);
      ev.setUint16(40, 1);
      ev.setUint16(74, 0x0018);
      ev.setInt16(76, -1);
      sampleEntry = box('avc1', entry, box('avcC', this.avcC || new Uint8Array(0)));
    } else {
      const entry = new Uint8Array(28);
      const ev = new DataView(entry.buffer);
      ev.setUint16(6, 1);
      ev.setUint16(16, this.audioChannels);
      ev.setUint16(18, 16);
      ev.setUint32(24, this.audioSampleRate << 16);
      sampleEntry = box('mp4a', entry, esdsBox(this.asc));
    }

    const stsd = fullBox('stsd', 0, 0, u32(1), sampleEntry);
    const stts = sttsBox(samples.map(s => s.duration));
    const keyframes = isVideo ? samples.map((s, i) => (s.key ? i + 1 : 0)).filter(Boolean) : [];
    const stblChildren = [stsd, stts];
    if (isVideo && keyframes.length) stblChildren.push(stssBox(keyframes));
    stblChildren.push(
      stscBox(),
      stszBox(samples.map(s => s.size)),
      stcoBox(samples.map(s => dataBaseOffset + s.offset))
    );

    const minf = box('minf', headerBox, dinfBox(), box('stbl', ...stblChildren));
    return {
      movieDur,
      trak: box('trak', tkhd, box('mdia', mdhd, hdlr, minf))
    };
  }

  buildMoov(dataBaseOffset) {
    const vTrack = this.buildTrack({ id: 1, isVideo: true, samples: this.videoSamples, dataBaseOffset });
    const aTrack = this.audioSamples.length
      ? this.buildTrack({ id: 2, isVideo: false, samples: this.audioSamples, dataBaseOffset })
      : null;
    const movieDur = Math.max(vTrack.movieDur, aTrack?.movieDur || 0);

    const mvhdBody = new Uint8Array(96);
    const mv = new DataView(mvhdBody.buffer);
    mv.setUint32(8, 1000);
    mv.setUint32(12, movieDur);
    mv.setUint32(16, 0x00010000);
    mv.setUint16(20, 0x0100);
    mv.setUint32(32, 0x00010000);
    mv.setUint32(48, 0x00010000);
    mv.setUint32(64, 0x40000000);
    mv.setUint32(92, aTrack ? 3 : 2);

    const mvhd = fullBox('mvhd', 0, 0, mvhdBody);
    return aTrack ? box('moov', mvhd, vTrack.trak, aTrack.trak) : box('moov', mvhd, vTrack.trak);
  }

  finalize() {
    const ftyp = box('ftyp', enc.encode('isom'), u32(512), enc.encode('isomiso2avc1mp41'));
    const probeMoov = this.buildMoov(0);
    const mdatDataOffset = ftyp.byteLength + probeMoov.byteLength + 8;
    const moov = this.buildMoov(mdatDataOffset);
    const mdat = box('mdat', ...this.mdatChunks);
    return concat(ftyp, moov, mdat);
  }
}
