import { readFile, writeFile, mkdir, mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseAsar, sha256 } from './asar.mjs';
import { analyzeOriginal, verifyOfficialExecutable } from './compatibility.mjs';
import { flatten } from './catalog.mjs';
import { catalogDigest, saveCatalogs } from './source-catalogs.mjs';
import { protectedTokens, textHash, validateTranslation } from './quality.mjs';
import { latestVersion, supportedVersions, readProfile, packPath } from './versions.mjs';

const read = async path => JSON.parse(await readFile(path, 'utf8'));
const write = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });

// Baselines share an append-only source table. Replaying an earlier update must
// not count strings introduced later as already translated.
async function baselineInventory(version) {
  packPath(version);
  const inventory = await read('profiles/' + version + '.catalog.json');
  const next = supportedVersions[supportedVersions.indexOf(version) + 1];
  if (next) {
    const updates = await read('translations/full/update-' + next + '.json');
    const cutoff = Math.min(...Object.keys(updates).map(Number));
    if (!Number.isSafeInteger(cutoff) || cutoff <= Math.max(...Object.values(inventory.renderer), ...Object.values(inventory.desktop))) {
      throw new Error('无法确认基线词典的原文范围');
    }
    inventory.sources.length = cutoff;
  }
  return inventory;
}

export function compareCatalogs(version, catalogs, baseline) {
  const sources = baseline.sources.slice();
  const ids = new Map(sources.map(({ sha256 }, i) => [sha256, i]));
  const inventory = { clientVersion: version, sources, renderer: {}, desktop: {} };
  const pending = new Map(), changes = {};
  for (const kind of ['renderer', 'desktop']) {
    const previous = baseline[kind], current = inventory[kind];
    const added = [], modified = [];
    for (const [key, source] of Object.entries(flatten(catalogs[kind]))) {
      const hash = textHash(source);
      let id = ids.get(hash);
      if (id === undefined) {
        id = sources.length;
        ids.set(hash, id);
        sources.push({ sha256: hash, ...protectedTokens(source) });
        pending.set(id, { id: String(id), source, keys: [] });
      }
      current[key] = id;
      pending.get(id)?.keys.push(kind + ':' + key);
      if (!Object.hasOwn(previous, key)) added.push(key);
      else if (previous[key] !== id) modified.push({ key, previous: previous[key], id });
    }
    changes[kind] = { added, modified, removed: Object.keys(previous).filter(key => !Object.hasOwn(current, key)) };
  }
  return { inventory, pending: [...pending.values()], changes };
}

function unique(source, pattern, name) {
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) throw new Error(name + ' 需要人工定位，匹配数 ' + matches.length);
  return matches[0][1];
}

export function exactProfile(archive, discovered) {
  const { compatibility, ...profile } = structuredClone(discovered.profile);
  const renderer = archive.read(profile.files.renderer.path).toString();
  const main = archive.read(profile.files.main.path).toString();
  const bindings = profile.adapter.renderer;
  bindings.preload = unique(compatibility.renderer.imports, /Japanese\]:async\(\)=>await ([\w$]+)\(/g, 'preload');
  bindings.useTranslation = unique(renderer, /([\w$]+)=\([\w$]+,([\w$]+)=\{\}\)=>\{const\{i18n:[\w$]+\}=\2,\{i18n:[\w$]+,defaultNS:[\w$]+\}=[\w$]+\.useContext\(/g, 'useTranslation');
  profile.adapter.main.i18n = unique(main, /function ([\w$]+)\(([\w$]+),([\w$]+)\)\{return [\w$]+\.t\(\2,\3\)\}/g, 'native i18n');
  profile.catalogSha256 = catalogDigest(profile, discovered.catalogs);
  return profile;
}

function scriptHashes(archive) {
  const files = {};
  for (const [path, entry] of archive.entries) {
    if (!path.startsWith('.vite/') || !path.endsWith('.js') || entry.unpacked || entry.link || /\/resources-[^/]+\.js$/.test(path)) continue;
    files[path] = entry.integrity.hash;
  }
  return files;
}

// Only suggest a match for a byte-identical module in the same directory.
// Two old paths must never compete for a single new module.
export function matchScripts(archive, manifest, previous) {
  const files = scriptHashes(archive);
  const before = previous ? scriptHashes(previous) : manifest.files;
  const group = hashes => {
    const index = new Map();
    for (const [path, digest] of Object.entries(hashes)) {
      const key = path.slice(0, path.lastIndexOf('/')) + '/' + digest;
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(path);
    }
    return index;
  };
  const current = group(files), reused = {};
  for (const [key, paths] of group(before)) {
    const matches = current.get(key);
    if (paths.length === 1 && matches?.length === 1) reused[paths[0]] = matches[0];
    else for (const path of paths) if (matches?.includes(path)) reused[path] = path;
  }
  const review = [], carried = [];
  const reviewed = new Set([...Object.keys(manifest.files), ...(manifest.entries ?? []).map(e => e.file)]);
  for (const path of reviewed) {
    if (manifest.files[path] && before[path] !== manifest.files[path]) throw new Error('基线模块指纹不一致：' + path);
    if (!reused[path]) review.push(path);
  }
  for (const entry of manifest.entries ?? []) {
    if (reused[entry.file]) carried.push({ ...entry, file: reused[entry.file] });
  }
  const known = new Set(Object.values(reused));
  return { files, reused, carried, review, scan: Object.keys(files).filter(path => !known.has(path)) };
}

export function checkAnswers(pending, answers, preserved = {}) {
  const keys = new Set(pending.map(item => item.id));
  const missing = [], errors = [];
  for (const id of new Set([...Object.keys(answers), ...Object.keys(preserved)])) {
    if (!keys.has(id)) errors.push('非本批次词条：' + id);
  }
  for (const { id, source } of pending) {
    if (!Object.hasOwn(answers, id)) { missing.push(id); continue; }
    try { validateTranslation(answers[id], { sha256: textHash(source), ...protectedTokens(source) }, id, preserved[id]); }
    catch (error) { errors.push(error.message); }
  }
  return { total: keys.size, missing, errors };
}

async function prepare(root, baselineVersion, previousPath) {
  const base = await baselineInventory(baselineVersion);
  let previous;
  if (previousPath) {
    const bytes = await readFile(previousPath);
    if (sha256(bytes) !== (await readProfile(baselineVersion)).asarSha256) throw new Error('基线 ASAR 与登记的原版不一致');
    previous = parseAsar(bytes);
  }
  const exePath = join(root, 'factory-desktop.exe');
  const [asar, exe] = await Promise.all([readFile(join(root, 'resources/app.asar')), readFile(exePath)]);
  verifyOfficialExecutable(exePath);
  if (sha256(exe) !== sha256(await readFile(exePath))) throw new Error('校验期间客户端已更改');
  const discovered = analyzeOriginal(asar, exe);
  const archive = parseAsar(asar);
  const profile = exactProfile(archive, discovered);
  const { version } = profile;
  const { inventory, pending, changes } = compareCatalogs(version, discovered.catalogs, base);
  const scripts = matchScripts(archive, await read('profiles/' + baselineVersion + '.hardcoded.json'), previous);
  const loader = discovered.catalogs.loader;
  const previousLoader = (await read(packPath(baselineVersion))).sourceHashes?.loader;
  const loaderHashes = Object.fromEntries(Object.entries(flatten(loader)).map(([key, value]) => [key, textHash(value)]));
  const loaderChanged = JSON.stringify(previousLoader) !== JSON.stringify(loaderHashes);
  await saveCatalogs(profile, discovered.catalogs);
  await mkdir('.local/adapt', { recursive: true });
  const dir = await mkdtemp('.local/adapt/' + version + '-');
  const draft = { profile, inventory, pending, changes, scripts, loader, answers: {}, preserved: {} };
  for (const [name, data] of Object.entries(draft)) await write(join(dir, name + '.json'), data);
  console.log(JSON.stringify({ dir, version, baselineVersion, pending: pending.length, loaderChanged,
    rendererAdded: changes.renderer.added.length, rendererChanged: changes.renderer.modified.length,
    desktopAdded: changes.desktop.added.length, desktopChanged: changes.desktop.modified.length,
    unchangedScripts: Object.keys(scripts.reused).length, scriptsToScan: scripts.scan.length,
    previousModulesNeedingReview: scripts.review.length, carriedEntries: scripts.carried.length }, null, 2));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    baseline: { type: 'string' }, previous: { type: 'string' }, check: { type: 'string' },
  } });
  if (values.check) {
    const load = name => read(join(values.check, name + '.json'));
    const result = checkAnswers(...await Promise.all(['pending', 'answers', 'preserved'].map(load)));
    console.log(JSON.stringify({ ...result, missing: result.missing.length, firstMissing: result.missing.slice(0, 10) }, null, 2));
    if (result.errors.length || result.missing.length) process.exitCode = 1;
  } else {
    if (positionals.length !== 1) throw new Error('用法：npm run adapt -- <原版客户端目录> [--baseline 版本] [--previous 旧版原始ASAR]');
    await prepare(resolve(positionals[0]), values.baseline ?? latestVersion, values.previous);
  }
}
