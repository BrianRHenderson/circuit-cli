import { rename } from 'node:fs/promises';

/**
 * Renames `from` over `to`. On Windows an editor, indexer or antivirus that has the file open makes
 * the rename fail with EPERM, EBUSY or EACCES for a moment, so it's retried for up to about a second.
 */
export async function renameOver(from: string, to: string) {
  const attempts = 6;
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= attempts || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw error;
      await new Promise((done) => setTimeout(done, 30 * 2 ** attempt));
    }
  }
}
