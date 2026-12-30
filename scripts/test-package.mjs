// Packs Circuit once, and checks that tarball as its users get it: `npm run test:package`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { npm, parseStdout, root, spawnNode, withFolder } from './packed.mjs';

/** Runs a check in a process of its own, and prints what it says when it's done. */
const check = (script, tarball) =>
  new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(process.execPath, [join(root, 'scripts', script), tarball], {
      cwd: root,
      // The checks must not hand this on to Circuit.
      env: { ...process.env, OPENAI_API_KEY: 'unused' },
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += chunk));
    child.on('error', reject);
    // Not "exit", which can come before the last output.
    child.on('close', (code) => {
      console.log(`\n${script}, ${((performance.now() - started) / 1000).toFixed(0)} s\n${output.trimEnd()}`);
      if (code === 0) resolve();
      else reject(new Error(`${script} failed with exit code ${code}.`));
    });
  });

await withFolder('package', async (dir) => {
  const [packed] = parseStdout(spawnNode(npm, ['pack', '--json', '--pack-destination', dir], root));
  // Git hides CRLF line endings in a checkout. They would change the archive, so it wouldn't be the one CI tested.
  for (const { path } of packed.files)
    assert.ok(!(await readFile(join(root, path))).includes('\r'), path + ' has CRLF line endings. Check it out again.');
  // Derive the expected output from source so stale dist files cannot bless themselves.
  const expected = ['LICENSE', 'README.md', 'package.json'];
  for (const file of await readdir(join(root, 'src'), { recursive: true })) {
    if (!file.endsWith('.ts') || file.endsWith('.d.ts')) continue;
    const base = 'dist/' + file.slice(0, -3).replaceAll('\\', '/');
    expected.push(base + '.js', base + '.d.ts');
  }
  assert.deepEqual(packed.files.map((file) => file.path).sort(), expected.sort(), 'Unexpected npm package contents');
  console.log(`Packed ${packed.filename} with the ${expected.length} expected files\n${packed.integrity}`);
  const tarball = join(dir, packed.filename);
  // Both finish before the tarball is removed.
  const results = await Promise.allSettled([
    check('packed-consumer.mjs', tarball),
    check('packed-upgrades.mjs', tarball),
  ]);
  for (const { reason } of results) if (reason) throw reason;
});
