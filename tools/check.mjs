import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { sha256 } from './asar.mjs';
import { flatten, placeholders } from './catalog.mjs';
import assert from 'node:assert/strict';
import { readFullCatalog } from './full-catalog.mjs';
import { adapterDigest } from './patch.mjs';
import { supportedVersions, latestVersion, readProfile, packPath } from './versions.mjs';
import { writeIfChanged } from './write-if-changed.mjs';

const phrases = await readFile('translations/phrases.tsv', 'utf8');
const overrides = JSON.parse(await readFile('translations/overrides.json'));
const desktop = JSON.parse(await readFile('translations/desktop.json'));
const contextOverrides = JSON.parse(await readFile('translations/context-overrides.json'));
const badges = JSON.parse(await readFile('translations/badges.json'));
const loader = JSON.parse(await readFile('translations/loader.json'));
const adapterSha256 = await adapterDigest();
const knownKeys = { renderer: new Set(), desktop: new Set() };
const release = JSON.parse(await readFile('package.json')).version;
const catalogCache = new Map(), updates = new Map();
const refresh = process.argv.includes('--refresh-legacy');
const packDigest = ({ digest, ...contents }) => sha256(Buffer.from(JSON.stringify(contents)));
for (const version of supportedVersions) {
  const pack = JSON.parse(await readFile(packPath(version)));
  assert.equal(pack.digest, packDigest(pack), `${version} 语言包校验失败`);
  const profile = await readProfile(version);
  const hardcodedProfile = JSON.parse(await readFile(`profiles/${version}.hardcoded.json`));
  const full = await readFullCatalog(version, catalogCache);
  assert.equal(full.missing.length, 0, '全量词典仍有缺项');
  assert.equal(full.failures.length, 0, JSON.stringify(full.failures));
  const inputs = (adapterSha256, { inventory, translations, preserved } = full) => sha256(Buffer.from(JSON.stringify({
    profile, phrases, overrides, contextOverrides, desktop, loader, hardcodedProfile, badges,
    full: { inventory, translations, preserved }, adapterSha256,
  })));
  const expected = inputs(adapterSha256);
  if (refresh && version !== latestVersion && (pack.version !== release || pack.inputsSha256 !== expected)) {
    // Require a complete match against previous inputs, allowing only an
    // append-only source shard that cannot have affected this older client.
    if (pack.inputsSha256 !== inputs(pack.adapterSha256)) {
      const shard = JSON.parse(await readFile(`translations/full/update-${latestVersion}.json`));
      const cutoff = Math.min(...Object.keys(shard).map(Number));
      const ids = [...Object.values(full.inventory.renderer), ...Object.values(full.inventory.desktop),
        ...Object.values(hardcodedProfile.sourceIds ?? {}), ...hardcodedProfile.entries.map(e => e.id).filter(id => id != null)];
      assert.ok(Number.isSafeInteger(cutoff) && ids.every(id => Number(id) < cutoff), '新增词条被旧版使用，需要重新构建');
      const prefix = values => Object.fromEntries(Object.entries(values).filter(([id]) => Number(id) < cutoff));
      const previous = { inventory: { ...full.inventory, sources: full.inventory.sources.slice(0, cutoff) },
        translations: prefix(full.translations), preserved: prefix(full.preserved) };
      assert.equal(pack.inputsSha256, inputs(pack.adapterSha256, previous), `${version} 旧版构建输入已变化，需要重新构建`);
    }
    Object.assign(pack, { version: release, adapterSha256, inputsSha256: expected });
    pack.digest = packDigest(pack);
    updates.set(packPath(version), Buffer.from(JSON.stringify(pack, null, 2) + '\n'));
  }
  assert.equal(pack.inputsSha256, expected, '译文或适配器已变化，需要 npm run build');
  assert.equal(pack.adapterSha256, adapterSha256);
  const { hardcoded, ...renderer } = pack.resources;
  const { hardcoded: nativeHardcoded, ...native } = pack.desktop.desktop;
  assert.deepEqual(Object.keys(flatten(renderer)).sort(), Object.keys(full.inventory.renderer).sort());
  assert.deepEqual(Object.keys(flatten({ desktop: native })).sort(), Object.keys(full.inventory.desktop).sort());
  assert.equal(pack.clientVersion, version);
  assert.equal(full.inventory.clientVersion, version);
  if (version === latestVersion || pack.sourceHashes) {
    for (const kind of ['renderer', 'desktop']) {
      assert.deepEqual(pack.sourceHashes?.[kind], Object.fromEntries(Object.entries(full.inventory[kind]).map(([key, id]) => [key, full.inventory.sources[id].sha256])), `${kind} 原文指纹与词典不一致`);
    }
    assert.deepEqual(Object.keys(pack.sourceHashes.loader).sort(), Object.keys(flatten(pack.loader)).sort(), '启动页原文指纹键不一致');
  }
  for (const name of ['renderer', 'desktop']) {
    for (const key of Object.keys(full.inventory[name])) knownKeys[name].add(key);
    assert.equal(pack.coverage[name].covered, Object.keys(full.inventory[name]).length);
  }
  assert.equal(pack.coverage.renderer.covered, pack.coverage.renderer.total);
  assert.equal(pack.coverage.desktop.covered, pack.coverage.desktop.total);
  assert.equal(pack.coverage.hardcoded.unresolved, 0);
  assert.equal(pack.hardcoded.entries.length, pack.coverage.hardcoded.localized);
  assert.equal(Object.keys(hardcoded).length, pack.coverage.hardcoded.rendererResources);
  assert.equal(Object.keys(nativeHardcoded).length, pack.coverage.hardcoded.desktopResources);
  assert.equal(pack.version, release);
  assert.equal(pack.hardcoded.useTranslation, profile.adapter.renderer.useTranslation);
  console.log(`Factory ${version}：全量词典、保留说明、格式、构建输入及覆盖检查通过；界面 ${pack.coverage.renderer.covered} 项，原生 ${pack.coverage.desktop.covered} 项。`);
}
for (const [name, values] of [['renderer', { ...overrides, ...contextOverrides }], ['desktop', desktop]]) {
  for (const key of Object.keys(values)) assert.ok(knownKeys[name].has(key), `所有适配版本均无此覆盖键：${name}:${key}`);
}
const seen = new Set();
for (const line of phrases.split(/\r?\n/)) {
  if (!line || line.startsWith('#')) continue;
  const [source, target] = line.split('\t');
  assert.ok(!seen.has(source), `重复译文：${source}`);
  seen.add(source);
  assert.deepEqual(placeholders(source), placeholders(target), `占位符不匹配：${source}`);
}
for (const path of ['tools/asar.mjs', 'tools/patch.mjs', 'tools/install.mjs', 'tools/cli.mjs', 'tools/catalog.mjs', 'tools/build-pack.mjs', 'tools/check.mjs', 'tools/extract-i18n.mjs', 'tools/hardcoded.mjs', 'tools/quality.mjs', 'tools/full-catalog.mjs', 'tools/versions.mjs', 'tools/cloud-native.mjs', 'tools/cloud-bridge.mjs', 'tools/package.mjs', 'tools/adapt.mjs', 'tools/source-catalogs.mjs', 'tools/write-if-changed.mjs', 'tools/compatibility.mjs']) execFileSync(process.execPath, ['--check', path], { stdio: 'inherit' });
for (const [path, bytes] of updates) await writeIfChanged(path, bytes);
if (refresh) console.log(`已更新 ${updates.size} 个旧版语言包的版本及校验信息。`);
