// Whether two paths, which may not exist yet, name one file. Only the file system can say: capitals, accents,
// links and short names all depend on it, and one computer can have several with different rules.
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

function statOf(path: string) {
  try {
    // Windows file IDs don't fit in a number.
    return statSync(path, { bigint: true });
  } catch {
    return undefined;
  }
}

/**
 * The numbers that identify what `path` leads to, read through a handle where it opens. On Windows 11 24H2, Node
 * 22.12 to 22.16, 23 and 24.0 to 24.1 report volume 0 for a path, except when its last name is a link.
 */
function identify(path: string) {
  let file: number | undefined;
  try {
    // A pipe would otherwise wait for a writer.
    file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    return fstatSync(file, { bigint: true });
  } catch {
    // Nothing to read with: the path is all there is.
    return statOf(path);
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

/** True for two existing paths of one file or folder, also through a link. */
function isSameEntry(a: string, b: string) {
  const [left, right] = [identify(a), identify(b)];
  if (!left || !right) return false;
  // Some network drives give every file the ID 0.
  if (left.ino && right.ino) return left.ino === right.ino && left.dev === right.dev;
  return realpathSync.native(a) === realpathSync.native(b);
}

/**
 * The absolute path without `..`, as the system finds it: it follows a link before the `..` after it goes up.
 * Windows goes up first.
 */
function locate(path: string, from = process.cwd()): string {
  if (process.platform === 'win32') return resolve(from, path);
  let place = isAbsolute(path) ? '/' : from;
  for (const part of path.split('/')) {
    if (part !== '..') place = resolve(place, part);
    // A folder that is missing can't be a link.
    else place = dirname(existsSync(place) ? realpathSync.native(place) : place);
  }
  return place;
}

/** The path that a write to `path` creates: a link to a missing file creates its target. */
function followLinks(path: string, linksLeft = 40): string {
  // Links can form a circle. Nothing can be written there.
  if (!linksLeft) return path;
  try {
    const target = readlinkSync(path);
    // A relative target starts at the folder that really holds the link.
    return followLinks(locate(target, realpathSync.native(dirname(path))), linksLeft - 1);
  } catch {
    return path; // Not a link.
  }
}

/** Splits a path into the closest folder that exists and what is missing below it. */
function split(path: string): { folder: string; missing: string[] } {
  const missing = [basename(path)];
  let folder = dirname(path);
  while (!statOf(folder) && dirname(folder) !== folder) {
    missing.unshift(basename(folder));
    folder = dirname(folder);
  }
  return { folder, missing };
}

/** Names that some file system may treat as equal: other capitals or accents, or Windows' ignored dots at the end. */
const loosely = (names: string[]) =>
  names
    .map((name) =>
      name
        .normalize('NFKC')
        .toUpperCase()
        .toLowerCase()
        .replace(/[. ]+$/, ''),
    )
    .join('/');

/** Tries both names in a temporary folder inside `folder`, so its own file system answers. */
function collide(folder: string, a: string[], b: string[]) {
  let probe: string | undefined;
  try {
    probe = mkdtempSync(join(folder, '.circuit-names-'));
    const file = join(probe, ...a);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
    return existsSync(join(probe, ...b));
  } catch {
    // Nothing can be written here, so neither report can replace the other.
    return false;
  } finally {
    if (probe) rmSync(probe, { recursive: true, force: true });
  }
}

/** Whether writing to `a` and to `b` would write one file. Leaves both as they are. */
export function isSameFile(a: string, b: string): boolean {
  const [left, right] = [locate(a), locate(b)];
  if (left === right) return true;
  const [leftStat, rightStat] = [statOf(left), statOf(right)];
  // If only one exists, the other name doesn't lead to it. Two names of a device, such as a terminal, are fine.
  if (leftStat || rightStat) return !!leftStat?.isFile() && isSameEntry(left, right);
  const [first, second] = [split(followLinks(left)), split(followLinks(right))];
  if (!isSameEntry(first.folder, second.folder)) return false;
  if (first.missing.join('/') === second.missing.join('/')) return true;
  return loosely(first.missing) === loosely(second.missing) && collide(first.folder, first.missing, second.missing);
}
