import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { expect, test } from 'vitest';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  exports: Record<string, { default?: string; import?: string }>;
};

/** The source file behind each entry in package.json's `exports`, by its import path. */
const entries = Object.entries(manifest.exports)
  .filter(([, target]) => (target.import ?? target.default)?.endsWith('.js'))
  .map(([path, target]) => ({
    name: path.replace(/^\./, 'circuit-cli'),
    file: join(src, (target.import ?? target.default)!.replace(/^\.\/dist\//, '').replace(/\.js$/, '.ts')),
  }));

test('the public exports of every entry point are the listed ones', async () => {
  const program = ts.createProgram(
    entries.map(({ file }) => file),
    { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, skipLibCheck: true, strict: true },
  );
  const checker = program.getTypeChecker();
  const sections = entries.map(({ name, file }) => {
    const module = checker.getSymbolAtLocation(program.getSourceFile(file)!)!;
    const lines = checker.getExportsOfModule(module).map((symbol) => {
      const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      const typeOnly = symbol.declarations?.some(ts.isTypeOnlyExportDeclaration);
      return (target.flags & ts.SymbolFlags.Value && !typeOnly ? '  ' : '  type ') + symbol.name;
    });
    return [name, ...lines.sort()].join('\n');
  });
  // To add or remove an export on purpose, run this file with `-u` and note the change in the changelog.
  await expect(sections.join('\n\n') + '\n').toMatchFileSnapshot('fixtures/exports.txt');
}, 60_000);

test('no source file imports the evidence list except the main entry point', () => {
  const list = join(src, 'evidence.ts');
  const importers = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .filter((file) => {
      const { importedFiles } = ts.preProcessFile(readFileSync(join(src, file), 'utf8'));
      return importedFiles.some(
        ({ fileName }) =>
          fileName.startsWith('.') && resolve(src, dirname(file), fileName).replace(/\.js$/, '.ts') === list,
      );
    });
  expect(importers).toEqual(['index.ts']);
});
