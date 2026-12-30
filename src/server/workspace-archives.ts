import { constants } from 'node:fs';
import { open, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { folderName, workspaceIdSchema, workspaceLimit } from '../shared/workbench.ts';
import { ResourceError } from './resources.ts';

const limit = 64 * 1024;
const manifest = z.array(z.object({
  workspaceId: workspaceIdSchema, archive: folderName, directories: z.array(folderName).min(1).max(1024),
}).strict()).max(workspaceLimit);
export type WorkspaceArchives = ReadonlyMap<string, { archive: string; directories: ReadonlySet<string> }>;

/** Operator-owned, outside all workspaces. A missing file leaves the ordinary no-links policy intact. */
export async function loadWorkspaceArchives(dataDirectory: string): Promise<WorkspaceArchives> {
  const result = new Map<string, { archive: string; directories: Set<string> }>();
  const file = await open(join(dataDirectory, 'workspace-archives.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw new Error('unsafe_workspace_archives');
    });
  if (!file) return result;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit || (info.mode & 0o077) ||
        (process.getuid && info.uid !== process.getuid())) throw new Error('unsafe_workspace_archives');
    const bytes = Buffer.alloc(info.size + 1);
    if ((await file.read(bytes)).bytesRead !== info.size) throw new Error('invalid_workspace_archives');
    const input = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, info.size));
    for (const { workspaceId, archive, directories } of manifest.parse(JSON.parse(input))) {
      const unique = new Set(directories);
      if (result.has(workspaceId) || unique.has(archive) || unique.size !== directories.length) throw new Error('invalid_workspace_archives');
      result.set(workspaceId, { archive, directories: unique });
    }
    return result;
  } catch { throw new Error('invalid_workspace_archives'); }
  finally { await file.close(); }
}

/** The literal link is a migration marker for native tools. Never open its target. Only insert the
 * configured prefix, leaving the rest verbatim for the ordinary per-component checks, including on save. */
export async function archivedPath(archives: WorkspaceArchives | undefined, id: string, root: string, path: string): Promise<string> {
  const rule = archives?.get(id);
  const first = path.split('/', 1)[0]!;
  if (!rule?.directories.has(first)) return path;
  let marker: string;
  try { marker = await readlink(join(root, first)); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EINVAL' || code === 'ENOENT') return path; // Ordinary directory before a move or after rollback.
    throw new ResourceError('file_reference_unavailable', 409);
  }
  if (marker !== rule.archive + '/' + first) throw new ResourceError('file_reference_forbidden', 403);
  return rule.archive + '/' + path;
}
