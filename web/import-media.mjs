import { loadImage, loadVideo } from './media.mjs';

export const audioAccept = 'audio/*,video/*,.mkv,.mxf,.mov,.avi,.flv,.mts,.m2ts,.mpeg,.ts,.vob,.wmv,.asf,.ogv,.rm';

function dataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function encodeWav(buffer, seconds) {
  const rate = buffer.sampleRate;
  const frames = Math.min(buffer.length, Math.round(seconds * rate));
  if (!frames) throw Error('В файле нет пригодного аудио');
  const bytes = frames * 4;
  const output = new DataView(new ArrayBuffer(44 + bytes));
  const tag = (at, text) => Array.from(text).forEach((char, i) => output.setUint8(at + i, char.charCodeAt(0)));
  const u32 = (at, number) => output.setUint32(at, number, true);
  const u16 = (at, number) => output.setUint16(at, number, true);
  tag(0, 'RIFF'); u32(4, 36 + bytes); tag(8, 'WAVE');
  tag(12, 'fmt '); u32(16, 16); u16(20, 1); u16(22, 2);
  u32(24, rate); u32(28, rate * 4); u16(32, 4); u16(34, 16);
  tag(36, 'data'); u32(40, bytes);
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(Math.min(1, buffer.numberOfChannels - 1));
  for (let i = 0; i < frames; i++) {
    output.setInt16(44 + i * 4, Math.max(-1, Math.min(1, left[i])) * 32767, true);
    output.setInt16(46 + i * 4, Math.max(-1, Math.min(1, right[i])) * 32767, true);
  }
  return new Blob([output.buffer], { type: 'audio/wav' });
}

async function soundtrack(file, duration, endpoint) {
  let failure;
  if (endpoint) {
    try {
      const response = await fetch(endpoint + '?duration=' + encodeURIComponent(duration), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file
      });
      if (response.ok) return response.blob();
      if (![404, 405].includes(response.status)) failure = await response.json().then(result => result.error);
    } catch { /* fallback to browser decoder */ }
  }
  try {
    const context = new OfflineAudioContext(2, 1, 48000);
    const buffer = await context.decodeAudioData(await file.arrayBuffer());
    return encodeWav(buffer, duration);
  } catch {
    throw Error(failure || 'Браузер не смог декодировать аудио из этого файла');
  }
}

export async function importMedia(file, kind, duration, endpoint) {
  if (file.size > 144 * 1024 * 1024) throw Error('Выберите файл меньше 144 МБ');
  if (kind === 'sound' || kind === 'audio') {
    return { name: file.name, data: await dataURL(await soundtrack(file, duration, endpoint)) };
  }
  const media = /\.svg$/i.test(file.name) && file.type !== 'image/svg+xml'
    ? new Blob([file], { type: 'image/svg+xml' }) : file;
  const allowRegex = kind === 'logo' || kind === 'image' ? /^image\// : /^(image|video)\//;
  if (!allowRegex.test(media.type)) {
    throw Error(kind === 'logo' || kind === 'image' ? 'Выберите изображение (PNG, JPG, WebP, SVG)' : 'Выберите видео или изображение');
  }
  const object = URL.createObjectURL(media);
  try {
    if (media.type.startsWith('image/')) await loadImage(object);
    else {
      const video = await loadVideo(object);
      video.removeAttribute('src');
      video.load();
    }
  } finally { URL.revokeObjectURL(object); }
  return { name: file.name, data: await dataURL(media) };
}
