import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';

let workerFile: string | undefined;
let forkUtility: typeof Electron.utilityProcess.fork | undefined;
let worker: Worker | Electron.UtilityProcess | undefined;
let nextId = 0;
const pending = new Map<
  number,
  {
    resolve: (value: any) => void;
    reject: (error: Error) => void;
    start: number;
  }
>();
let longestRequest = 0;

export function configureJsonStorage(
  file: string,
  fork: typeof Electron.utilityProcess.fork,
) {
  workerFile = file;
  forkUtility = fork;
}

export function jsonStorageMetrics() {
  const snapshot = {
    pending: pending.size,
    maxRequestMs: Math.round(longestRequest),
  };
  longestRequest = 0;
  return snapshot;
}

function storageWorker() {
  if (worker) return worker;
  const file = workerFile ?? path.resolve('extraResources/task-storage.cjs');
  const current = forkUtility
    ? forkUtility(file, [], { serviceName: 'smartsub-task-storage' })
    : new Worker(file);
  const failed = (error: Error) => {
    if (worker !== current) return;
    worker = undefined;
    pending.forEach(({ reject }) => reject(error));
    pending.clear();
  };
  if (current instanceof Worker) current.on('error', failed);
  current.on('exit', (code) =>
    failed(new Error(`Task storage worker exited (${code})`)),
  );
  current.on('message', ({ id, value, error }) => {
    if (worker !== current) return;
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    longestRequest = Math.max(
      longestRequest,
      performance.now() - request.start,
    );
    if (!pending.size && current instanceof Worker) current.unref();
    if (error)
      request.reject(
        Object.assign(new Error(error.message), { code: error.code }),
      );
    else request.resolve(value);
  });
  worker = current;
  return current;
}

function request<T>(
  operation: 'read' | 'write' | 'remove' | 'prepare',
  target: string,
  value?: unknown,
  mustExist?: boolean,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const current = storageWorker();
    const id = ++nextId;
    pending.set(id, { resolve, reject, start: performance.now() });
    if (current instanceof Worker) current.ref();
    try {
      current.postMessage({ id, operation, target, value, mustExist });
    } catch (error) {
      pending.delete(id);
      if (!pending.size && current instanceof Worker) current.unref();
      reject(error);
    }
  });
}

export const readStoredJson = <T>(target: string) =>
  request<T | null>('read', target);
export const writeStoredJson = (
  target: string,
  value: unknown,
  mustExist = false,
) => request<void>('write', target, value, mustExist);
export const prepareStoredJson = (target: string, value: unknown) =>
  request<string>('prepare', target, value);
export const removeStoredJson = (target: string) =>
  request<void>('remove', target);
