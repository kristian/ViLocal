import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);

// the local modules a module imports, transitively, including itself
async function localModules(file, found = new Set()) {
  found.add(file);
  const source = await readFile(new URL(file, root), 'utf8');
  for (const [, dependency] of source.matchAll(/from '\.\/([^']+\.js)'/g)) {
    found.has(dependency) || await localModules(dependency, found);
  }
  return found;
}

test('the package lists exactly the modules the vilocal bin imports', async () => {
  const { bin, files } = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  const modules = await localModules(bin.replace(/^\.\//, ''));
  assert.deepEqual(files.map(file => file.replace(/^\//, '')).sort(), [...modules].sort());
});
