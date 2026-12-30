import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';

test(
  'the package check reads line endings from the archive even if postpack changed the checkout',
  { timeout: 30000 },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'circuit-package-'));
    try {
      mkdirSync(join(dir, 'src'));
      mkdirSync(join(dir, 'scripts'));
      for (const file of ['test-package.mjs', 'packed.mjs'])
        copyFileSync(new URL('../scripts/' + file, import.meta.url), join(dir, 'scripts', file));
      // Isolate the pack step. These consumers would otherwise need the registry.
      for (const file of ['packed-consumer.mjs', 'packed-upgrades.mjs']) writeFileSync(join(dir, 'scripts', file), '');
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: 'line-endings-fixture',
          version: '1.0.0',
          files: ['LICENSE', 'README.md'],
          scripts: { postpack: 'node restore.cjs' },
        }),
      );
      writeFileSync(join(dir, 'restore.cjs'), String.raw`require('node:fs').writeFileSync('LICENSE', 'ok\n')`);
      writeFileSync(join(dir, 'README.md'), 'ok\n');
      writeFileSync(join(dir, 'LICENSE'), 'bad\r\n');
      const pack = () => spawnSync(process.execPath, ['scripts/test-package.mjs'], { cwd: dir, encoding: 'utf8' });
      const bad = pack();
      expect(readFileSync(join(dir, 'LICENSE'), 'utf8'), bad.stderr).toBe('ok\n');
      expect(bad.stderr).toContain('LICENSE has CRLF line endings');
      expect(bad.status).toBe(1);
      const good = pack();
      expect(good.status, good.stderr).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
