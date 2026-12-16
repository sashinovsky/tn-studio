import { Mp4Muxer } from './mp4-muxer.mjs';

async function pickVideoConfig(width, height, fps) {
  const codecs = ['avc1.42002a', 'avc1.4d002a', 'avc1.64002a'];
  for (const codec of codecs) {
    const cfg = {
      codec,
      width,
      height,
      bitrate: 14_000_000,
      framerate: fps,
      latencyMode: 'realtime',
      avc: { format: 'avc' }
    };
    const res = await VideoEncoder.isConfigSupported(cfg).catch(() => null);
    if (res?.supported) return res.config;
  }
  return null;
}

async function encodeAudioTrack(muxer, track, durationSec) {
  if (!track || typeof AudioEncoder !== 'function') return;
  const audioCfg = { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 192_000 };
  const support = await AudioEncoder.isConfigSupported(audioCfg).catch(() => null);
  if (!support?.supported) return;

  const response = await fetch(track.url);
  if (!response.ok) return;
  const raw = await response.arrayBuffer();
  const decodeCtx = new OfflineAudioContext(2, 1, 48000);
  const decoded = await decodeCtx.decodeAudioData(raw);

  const sampleRate = 48000;
  const totalSamples = Math.round(durationSec * sampleRate);
  const offline = new OfflineAudioContext(2, totalSamples, sampleRate);
  const src = offline.createBufferSource();
  src.buffer = decoded;

  const trimIn = Math.max(0, track.in || 0);
  const trimOut = Math.min(track.out ?? durationSec, durationSec);
  const length = Math.max(0, trimOut - trimIn);
  const offset = Math.max(0, trimIn - (track.start || 0));

  if (length > 0 && offset < decoded.duration) {
    const gain = offline.createGain();
    const [gl, gr] = Array.isArray(track.gain) ? track.gain : [1, 1];
    gain.gain.value = Math.max(0, Math.min(1, (gl + gr) / 2));
    src.connect(gain).connect(offline.destination);
    src.start(trimIn, offset, length);
  }
  const rendered = await offline.startRendering();

  let encoderError = null;
  const encoder = new AudioEncoder({
    output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
    error: err => { encoderError = err; }
  });
  encoder.configure(support.config);

  const ch0 = rendered.getChannelData(0);
  const ch1 = rendered.getChannelData(1);
  const block = 1024;
  for (let pos = 0; pos < totalSamples; pos += block) {
    if (encoderError) throw encoderError;
    const count = Math.min(block, totalSamples - pos);
    const planar = new Float32Array(count * 2);
    planar.set(ch0.subarray(pos, pos + count), 0);
    planar.set(ch1.subarray(pos, pos + count), count);
    const audioData = new AudioData({
      format: 'f32-planar',
      sampleRate,
      numberOfFrames: count,
      numberOfChannels: 2,
      timestamp: Math.round(pos * 1e6 / sampleRate),
      data: planar
    });
    encoder.encode(audioData);
    audioData.close();
  }
  await encoder.flush();
  encoder.close();
  if (encoderError) throw encoderError;
}

async function fallbackMediaRecorder({ renderer, scene, background, count, onProgress }) {
  const canvas = renderer.canvas;
  const stream = canvas.captureStream(0);
  const videoTrack = stream.getVideoTracks()[0];
  const mimeType = ['video/mp4', 'video/webm;codecs=vp8', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t));
  if (!mimeType) throw Error('Браузер не поддерживает запись видео');
  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 14_000_000 });
  const chunks = [];
  recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  const done = new Promise((resolve, reject) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType }));
    recorder.onerror = e => reject(e.error || Error('Ошибка записи'));
  });
  recorder.start(500);
  const frameMs = 1000 / scene.fps;
  for (let f = 0; f < count; f++) {
    await renderer.render(f, { playing: false, resolution: 1, background });
    if (typeof videoTrack.requestFrame === 'function') videoTrack.requestFrame();
    onProgress?.(f + 1, count);
    await new Promise(r => setTimeout(r, frameMs));
  }
  recorder.stop();
  return done;
}

export async function exportBrowserMp4({ renderer, scene, track = null, background = '#0b0c0d', frames = null, onProgress = null }) {
  const count = frames ?? scene.frames;
  if (typeof VideoEncoder !== 'function') {
    return fallbackMediaRecorder({ renderer, scene, background, count, onProgress });
  }
  const config = await pickVideoConfig(scene.width, scene.height, scene.fps);
  if (!config) {
    return fallbackMediaRecorder({ renderer, scene, background, count, onProgress });
  }

  const muxer = new Mp4Muxer({
    width: scene.width,
    height: scene.height,
    fps: scene.fps
  });

  let encoderError = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: err => { encoderError = err; }
  });
  encoder.configure(config);

  const frameDurationUs = Math.round(1e6 / scene.fps);
  const keyInterval = Math.max(1, Math.round(scene.fps));

  try {
    await encodeAudioTrack(muxer, track, count / scene.fps);

    let lastYield = performance.now();
    for (let f = 0; f < count; f++) {
      if (encoderError) throw encoderError;
      await renderer.render(f, { playing: false, resolution: 1, background, sequential: true });
      while (encoder.encodeQueueSize > 8) {
        await new Promise(r => setTimeout(r, 4));
      }
      const vf = new VideoFrame(renderer.canvas, {
        timestamp: f * frameDurationUs,
        duration: frameDurationUs
      });
      encoder.encode(vf, { keyFrame: f % keyInterval === 0 });
      vf.close();
      const now = performance.now();
      if (now - lastYield > 50 || f === count - 1) {
        onProgress?.(f + 1, count);
        lastYield = now;
        await new Promise(r => setTimeout(r, 0));
      }
    }

    await encoder.flush();
    if (encoderError) throw encoderError;
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }

  const mp4Bytes = muxer.finalize();
  return new Blob([mp4Bytes], { type: 'video/mp4' });
}
