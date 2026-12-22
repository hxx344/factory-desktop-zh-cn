// Development only. Never ship original English resources in the release ZIP.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeIfChanged } from './write-if-changed.mjs';
import { sha256 } from './asar.mjs';
import { extractCatalog } from './catalog.mjs';

const cacheRoot = '.local/catalogs';

function serialize(profile, catalogs) {
  const { version, asarSha256, adapter } = profile;
  return Buffer.from(JSON.stringify({
    format: 1, version, asarSha256, rendererRoot: adapter.renderer.englishRoot, desktopRoot: adapter.main.englishRoot,
    renderer: catalogs.renderer, desktop: catalogs.desktop,
  }));
}

export function catalogDigest(profile, catalogs) {
  return sha256(serialize(profile, catalogs));
}

export async function saveCatalogs(profile, catalogs, directory = cacheRoot) {
  const bytes = serialize(profile, catalogs);
  const digest = sha256(bytes);
  if (digest !== profile.catalogSha256) throw new Error('静态词典与登记的指纹不符');
  await writeIfChanged(join(directory, digest + '.json'), bytes);
}

export async function loadSourceCatalogs(archive, profile, { directory = cacheRoot, fresh = false } = {}) {
  if (sha256(archive.bytes) !== profile.asarSha256) throw new Error(`需要原版 ${profile.version} 资源，不能从已修改的客户端生成语言包`);
  const digest = profile.catalogSha256;
  if (digest && !/^[a-f0-9]{64}$/.test(digest)) throw new Error('静态词典指纹格式错误');
  if (digest && !fresh) {
    const bytes = await readFile(join(directory, digest + '.json')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (bytes && sha256(bytes) === digest) {
      const data = JSON.parse(bytes);
      if (data.format === 1 && data.asarSha256 === profile.asarSha256 && data.version === profile.version
        && data.rendererRoot === profile.adapter.renderer.englishRoot && data.desktopRoot === profile.adapter.main.englishRoot) {
        return { renderer: data.renderer, desktop: data.desktop, cached: true };
      }
    }
  }
  const raw = extractCatalog(archive.read(profile.files.renderer.path).toString(), profile.adapter.renderer.englishRoot, true);
  const renderer = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key.replace(/^.*\//, '').replace(/\.json$/, ''), value]));
  const desktop = extractCatalog(archive.read(profile.files.main.path).toString(), profile.adapter.main.englishRoot);
  if (digest) await saveCatalogs(profile, { renderer, desktop }, directory);
  return { renderer, desktop, cached: false };
}
