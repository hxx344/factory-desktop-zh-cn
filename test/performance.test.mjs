import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAsar, writeAsar, sha256 } from '../tools/asar.mjs';
import { applyHardcoded } from '../tools/hardcoded.mjs';
import { checkAnswers, compareCatalogs, matchScripts } from '../tools/adapt.mjs';
import { catalogDigest, loadSourceCatalogs } from '../tools/source-catalogs.mjs';
import { discoverCompatibility } from '../tools/compatibility.mjs';
import { textHash } from '../tools/quality.mjs';

test('batch edits use original UTF-16 offsets, including adjacent and repeated literals', () => {
  const source = '😀' + '"abc"'.repeat(1500);
  const entries = Array.from(source.matchAll(/"abc"/g), ({ index: start }, i) =>
    ({ file: 'a', raw: '"abc"', start, end: start + 5, id: String(i) }));
  const manifest = { files: { a: textHash(source) }, entries: [...entries].reverse() };
  const expected = '😀' + entries.map(e => '__factoryZhUi("' + e.id + '","abc")').join('');
  assert.equal(applyHardcoded(source, 'a', manifest), expected);
  assert.throws(() => applyHardcoded(source, 'a', { ...manifest, entries: [entries[0], entries[0]] }), /重叠/);
  assert.throws(() => applyHardcoded(source, 'a', { ...manifest, entries: [{ ...entries[0], raw: 'changed' }] }), /位置不匹配/);
  assert.throws(() => applyHardcoded(source, 'a', { ...manifest, entries: [{ ...entries[0], start: 2.1 }] }), /无效/);
});

test('a new release reuses moved sources, groups new strings across runtimes and checks only its answers', () => {
  const base = { sources: [{ sha256: textHash('Open') }], renderer: { gone: 0, kept: 0 }, desktop: {} };
  const source = 'Run {{count}} jobs';
  const { inventory, changes, pending } = compareCatalogs('2.0.0', {
    renderer: { kept: source, moved: 'Open' }, desktop: { run: source },
  }, base);
  assert.deepEqual(inventory.renderer, { kept: 1, moved: 0 });
  assert.equal(base.sources.length, 1);
  assert.deepEqual(changes.renderer, { added: ['moved'], modified: [{ key: 'kept', previous: 0, id: 1 }], removed: ['gone'] });
  assert.deepEqual(pending, [{ id: '1', source, keys: ['renderer:kept', 'desktop:run'] }]);
  assert.deepEqual(checkAnswers(pending, {}).missing, ['1']);
  assert.equal(checkAnswers(pending, { 1: '运行任务', 0: '打开' }).errors.length, 2);
  assert.equal(checkAnswers(pending, { 1: source }).errors.length, 1);
  assert.deepEqual(checkAnswers(pending, { 1: '运行 {{count}} 个任务' }), { total: 1, missing: [], errors: [] });
  assert.deepEqual(checkAnswers(pending, { 1: source }, { 1: '测试保留说明' }).errors, []);
  assert.throws(() => discoverCompatibility(null, null, null), /基线/);
});

test('unchanged module hashes can follow a rename, reused filenames and ambiguous duplicates need review', () => {
  const entries = new Map([['.vite/a.js', 'changed'], ['.vite/new.js', 'same'], ['.vite/x.js', 'twice'], ['.vite/y.js', 'twice']]
    .map(([name, hash]) => [name, { integrity: { hash } }]));
  const result = matchScripts({ entries }, { files: { '.vite/a.js': 'old', '.vite/b.js': 'same', '.vite/c.js': 'twice' } });
  assert.deepEqual(result.reused, { '.vite/b.js': '.vite/new.js' });
  assert.deepEqual(result.review, ['.vite/a.js', '.vite/c.js']);
  assert.deepEqual(result.scan, ['.vite/a.js', '.vite/x.js', '.vite/y.js']);
  const previous = { entries: new Map([
    ['.vite/old.js', { integrity: { hash: 'same' } }],
    ['.vite/duplicate.js', { integrity: { hash: 'same' } }],
    ['.vite/a.js', { integrity: { hash: 'changed' } }],
  ]) };
  const reviewed = matchScripts({ entries }, { files: {}, entries: [
    { file: '.vite/old.js', decision: 'preserved' }, { file: '.vite/a.js', decision: 'preserved' },
  ] }, previous);
  assert.deepEqual(reviewed.carried, [{ file: '.vite/a.js', decision: 'preserved' }]);
  assert.deepEqual(reviewed.review, ['.vite/old.js']);
  assert.throws(() => matchScripts({ entries }, { files: { '.vite/a.js': 'bad' } }, previous), /基线模块/);
});

test('catalog reuse requires both the pinned archive and the pinned extracted contents', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'factory-catalog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const archive = parseAsar(writeAsar({ header: { files: {} }, bytes: Buffer.alloc(0), base: 0 }, new Map([
    ['renderer.js', 'const en=Object.freeze({"./common.json":{save:"Save"}});'],
    ['main.js', 'const en={desktop:{open:"Open"}};'],
  ])));
  const profile = { version: '2.0.0', asarSha256: sha256(archive.bytes),
    adapter: { renderer: { englishRoot: 'en' }, main: { englishRoot: 'en' } },
    files: { renderer: { path: 'renderer.js' }, main: { path: 'main.js' } } };
  const cold = await loadSourceCatalogs(archive, profile, { directory });
  assert.equal(cold.cached, false);
  profile.catalogSha256 = catalogDigest(profile, cold);
  const path = join(directory, profile.catalogSha256 + '.json');
  const load = (fresh = false) => loadSourceCatalogs(archive, profile, { directory, fresh });
  assert.equal((await load()).cached, false);
  const warm = await load();
  assert.equal(warm.cached, true);
  assert.equal(warm.renderer.common.save, 'Save');
  assert.equal(warm.desktop.desktop.open, 'Open');
  assert.equal((await load(true)).cached, false);
  await writeFile(path, 'broken');
  assert.equal((await load()).cached, false);
  assert.equal(sha256(await readFile(path)), profile.catalogSha256);
  profile.catalogSha256 = '0'.repeat(64);
  await assert.rejects(load(), /静态词典/);
  profile.catalogSha256 = catalogDigest(profile, cold);
  archive.bytes[archive.bytes.length - 1] ^= 1;
  await assert.rejects(load(), /需要原版/);
});
