import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function existsNonEmpty(file) {
  try {
    const info = await stat(file);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

export async function prepareMedia(rootDir = fileURLToPath(new URL('../', import.meta.url))) {
  const tn2109Dir = join(rootDir, 'packs', 'tn2109');
  const manifestPath = join(tn2109Dir, 'sources_manifest.json');
  const graphPath = join(tn2109Dir, 'ir', 'project.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const graph = JSON.parse(await readFile(graphPath, 'utf8'));

  const browserDir = join(tn2109Dir, 'sources', 'browser');
  await mkdir(browserDir, { recursive: true });

  let transcoded = 0;
  let skipped = 0;
  const updatedUrls = new Map();

  for (const asset of manifest.assets) {
    if (asset.kind !== 'video' || !asset.export_path) continue;
    const src = join(tn2109Dir, asset.export_path);
    const outName = basename(asset.export_path, extname(asset.export_path)) + '.mp4';
    const dst = join(browserDir, outName);
    const relUrl = 'sources/browser/' + encodeURIComponent(outName);

    if (await existsNonEmpty(dst)) {
      skipped++;
    } else if (await existsNonEmpty(src)) {
      const tmp = join(browserDir, '.' + outName + '.tmp.mp4');
      const vf = asset.server_decode
        ? "scale=in_color_matrix=bt709:in_range=full:out_range=full,format=rgb24,lutrgb=r='0.951*val+13.24':g='0.951*val+13.24':b='0.951*val+13.24',format=yuv420p"
        : "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease,format=yuv420p";
      const crf = asset.server_decode ? '17' : '18';
      try {
        console.log(`Preparing ${outName} (${asset.server_decode ? 'High-10 -> 8-bit AE levels' : '1080p fast-seek proxy'})...`);
        await run('ffmpeg', [
          '-nostdin', '-v', 'error', '-y', '-i', src,
          '-vf', vf, '-c:v', 'libx264', '-preset', 'medium', '-crf', crf,
          '-g', '15', '-bf', '0', '-movflags', '+faststart', '-an', tmp
        ], { timeout: 300_000 });
        await rename(tmp, dst);
        transcoded++;
      } finally {
        await rm(tmp, { force: true }).catch(() => {});
      }
    }

    if (await existsNonEmpty(dst)) {
      asset.url = relUrl;
      asset.server_decode = false;
      updatedUrls.set(asset.id, relUrl);
    }
  }

  for (const asset of graph.assets) {
    if (updatedUrls.has(asset.id)) {
      asset.url = updatedUrls.get(asset.id);
      asset.server_decode = false;
    }
  }

  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(graphPath, JSON.stringify(graph));
  return { transcoded, skipped };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = await prepareMedia();
  console.log(`Media ready: ${res.transcoded} transcoded, ${res.skipped} cached.`);
}
