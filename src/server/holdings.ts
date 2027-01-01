import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { snapshot, type NotebookReply, type ReadProblem, type SnapshotRef } from '../shared/notebook.ts';
import type { HoldingsSettings } from './harness-config.ts';
import { readBytes, withWorkspaceDirectory } from './workspace-documents.ts';

type Workspace = { directory:string; identity:string };
type Result = Extract<NotebookReply,{result:'original'|'holdings'|'problem'}>;
const problem = (reason:ReadProblem):Result => ({result:'problem',reason});
const unavailable = problem('unavailable');
let running = 0;

// The operator supplies a read-only installation outside every workspace. Never search PATH or import from cwd.
async function trusted(path:string, directory = false) {
  const stat = await lstat(path);
  return (directory ? stat.isDirectory() : stat.isFile()) && !(stat.mode & 0o022) &&
    (stat.uid === 0 || stat.uid === process.getuid?.()) && await realpath(path) === path;
}
async function project(config:HoldingsSettings, cwd:string, through?:string):Promise<Result> {
  const scripts = join(config.pluginRoot,'scripts');
  const script = join(scripts,'holdings.py');
  if (!await trusted(config.python) || !await trusted(config.pluginRoot,true) ||
      !await trusted(scripts,true) || !await trusted(script)) return unavailable;
  const args = ['-I','-B',script,'read',...(through ? [through] : [])];
  return new Promise(resolve => {
    const child = execFile(config.python,args,{
      cwd, env:{LANG:'C.UTF-8'}, timeout:8000, killSignal:'SIGKILL', maxBuffer:8*1024*1024, encoding:'buffer',
    }, (error,out,err) => {
      if (error) {
        if (error.code === 1 && !error.killed) {
          const code = err.subarray(0,32).toString().split(' ')[0];
          if (code === 'not_found' || code === 'invalid_snapshot' || code === 'missing_file') return resolve(problem(code));
        }
        return resolve(unavailable);
      }
      try {
        const data = snapshot.parse(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(out)));
        resolve(data.through === (through ?? null) ? {result:'holdings',data} : unavailable);
      } catch { resolve(unavailable); }
    });
    child.stdin?.end();
  });
}

export async function readHoldings(config:HoldingsSettings, workspace:Workspace, query:{through?:string;ref?:SnapshotRef}):Promise<Result> {
  if (running >= 4) return unavailable;
  running++;
  try {
    const {directory,identity} = workspace;
    const result = await withWorkspaceDirectory(directory,[],cwd => project(config,cwd,query.ref?.date ?? query.through),identity);
    if (result.result !== 'holdings') return result;
    const {date,base,rows} = result.data;
    if (query.ref && (date !== query.ref.date || base !== query.ref.base)) return problem('changed');
    return await withWorkspaceDirectory<Result>(directory,['holdings',date],async folder => {
      const {bytes} = await readBytes(folder,'portfolio.md',512*1024);
      if (createHash('sha256').update(bytes).digest('hex') !== base) return problem('changed');
      const text = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
      if ((rows.at(-1)?.line ?? 0) > text.split('\n').length) return unavailable;
      return query.ref ? {result:'original',text} : result;
    },identity);
  } catch { return unavailable; }
  finally { running--; }
}
