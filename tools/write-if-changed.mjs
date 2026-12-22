import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

// Keep the last complete pack readable throughout a rebuild.
export async function writeIfChanged(file, bytes) {
  const previous = await readFile(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (previous?.equals(bytes)) return false;
  await mkdir(dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, bytes, { flag: 'wx' });
    await rename(temp, file);
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  return true;
}
