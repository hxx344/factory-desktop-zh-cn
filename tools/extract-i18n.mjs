import { mkdir, writeFile } from 'node:fs/promises';
import { loadSourceCatalogs } from './source-catalogs.mjs';
import { readAsar, sha256 } from './asar.mjs';
import { flatten } from './catalog.mjs';
import { readProfile, latestVersion } from './versions.mjs';

const [input, versionArg] = process.argv.slice(2).filter(arg => arg !== '--fresh');
const profile = await readProfile(versionArg ?? latestVersion);
const path = input ?? `${process.env.LOCALAPPDATA}/Factory/app-${profile.version}/resources/app.asar`;
const asar = await readAsar(path);
const { renderer: resources, cached } = await loadSourceCatalogs(asar, profile, { fresh: process.argv.includes('--fresh') });
const flat = flatten(resources);
await mkdir('.local', { recursive: true });
await writeFile(`.local/${profile.version}-en.json`, `${JSON.stringify(resources, null, 2)}\n`);
await writeFile(`.local/${profile.version}-en-flat.json`, `${JSON.stringify(flat, null, 2)}\n`);
console.log(JSON.stringify({ version: profile.version, cached, renderer: profile.files.renderer.path, sha256: sha256(asar.read(profile.files.renderer.path)), namespaces: Object.keys(resources), entries: Object.keys(flat).length }, null, 2));
