import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { defineAdapter } from './core.js';

// The child imports an explicitly selected application module. IPC uses advanced
// serialization so the parent can reject lossy values before persisting them.
const worker = `
process.once('message', async input => {
 try {
  const module=await import(process.argv[1]);
  const value=await module[process.argv[2]](input);
  process.send({ok:true,value});
 } catch(error) {
  process.send({ok:false,error:String(error)});
 }
});`;
export function processAgent<I, O>(file: string, exportName = 'default') {
  return defineAdapter<I, O>({
    name: 'child-process',
    capabilities: { tools: 'unavailable', models: 'unavailable', cancellation: true },
    execute(input, { signal }) {
      return new Promise<O>((resolveValue, reject) => {
        signal.throwIfAborted();
        const child = spawn(
          process.execPath,
          ['--input-type=module', '--eval', worker, pathToFileURL(resolve(file)).href, exportName],
          { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced', windowsHide: true },
        );
        const stop = () => {
          child.kill('SIGKILL');
        };
        signal.addEventListener('abort', stop, { once: true });
        child.once('error', reject);
        child.once('exit', (code) => {
          signal.removeEventListener('abort', stop);
          reject(Error('Agent process exited before sending a result (' + code + ').'));
        });
        child.once('message', (message: any) => {
          stop();
          if (message?.ok) resolveValue(message.value);
          else reject(Error(message?.error ?? 'Invalid child response.'));
        });
        child.send(input as any, (error) => {
          if (error) {
            stop();
            reject(error);
          }
        });
      });
    },
  });
}
