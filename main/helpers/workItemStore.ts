import fs from 'node:fs';
import { prepareStoredJson } from './jsonStorage';
import { projectChanges } from './taskChanges';
import { readJson, writeJson } from './taskRuns/storageIO';
import { assertTaskStorageWritable } from './taskRuns/maintenance';
import { TASK_STAGE_KEYS as STAGE_KEYS } from '../../types/taskStages';
import { store } from './store';
import type { IFiles, TaskProject } from '../../types';
import type { ProofreadTask } from '../../types/proofread';
import { deriveProofreadTaskStatus } from '../../types/proofread';
import type { WorkItem } from '../../types/workItem';
import { WORK_ITEM_MIGRATION_VERSION } from '../../types/workItem';
import {
  derivePipelineWorkItemStatus,
  migrateLegacyStoresToWorkItems,
  buildTaskName,
} from './workItemMigration';

const WORK_ITEMS_KEY = 'workItems';
const MIGRATION_VERSION_KEY = 'workItemsMigrationVersion';

function normalizeProofreadStatus(item: WorkItem): WorkItem {
  if (item.type !== 'proofread') return item;
  const status =
    deriveProofreadTaskStatus(item.proofreadEntries || []) === 'completed'
      ? 'done'
      : 'running';
  return {
    ...item,
    status,
    finishedAt:
      status === 'done' ? (item.finishedAt ?? item.updatedAt) : undefined,
  };
}

function markInterruptedFile(file: IFiles): IFiles {
  const next: Record<string, any> = { ...file };
  for (const key of STAGE_KEYS) {
    if (next[key] === 'loading') {
      next[key] = 'error';
      next[`${key}Error`] = 'TASK_INTERRUPTED';
    }
  }
  if (
    next.taskActivity &&
    ['running', 'cancelling'].includes(next.taskActivity.status)
  ) {
    next.taskActivity = {
      ...next.taskActivity,
      status: 'interrupted',
      units: [],
      sequence: next.taskActivity.sequence + 1,
      updatedAt: Date.now(),
    };
  }
  return next as IFiles;
}

function applyInterruptedMarkToWorkItems() {
  workItems.forEach((item, id) => workItems.set(id, interruptWorkItem(item)));
}

function interruptWorkItem(item: WorkItem): WorkItem {
  if (item.type === 'proofread') return normalizeProofreadStatus(item);
  if (item.type === 'download') {
    // 下载可断点续传：执行中的条目退回待下载（''），任务标记中断，
    // 「继续下载」时对未完成条目重新入列即可从断点恢复。
    if (item.status !== 'running' && item.status !== 'waiting') return item;
    const downloadEntries = (item.downloadEntries || []).map((entry) =>
      entry.status === 'loading' ? { ...entry, status: '' as const } : entry,
    );
    return item.status === 'running'
      ? { ...item, downloadEntries, status: 'interrupted' as const }
      : { ...item, downloadEntries };
  }
  if (item.type === 'compose' || item.type === 'toolbox') {
    return item.status === 'running' || item.status === 'waiting'
      ? { ...item, status: 'interrupted' as const }
      : item;
  }
  if (item.type === 'dubbing') {
    // 配音是会话级工作项（无 pipelineFiles）：上次退出时仍在跑 → 标记中断。
    return item.status === 'running'
      ? { ...item, status: 'interrupted' as const }
      : item;
  }
  const pipelineFiles = (item.pipelineFiles || []).map(markInterruptedFile);
  return {
    ...item,
    pipelineFiles,
    status: derivePipelineWorkItemStatus(pipelineFiles),
  };
}

let workItems = new Map<string, WorkItem>();
let storageFile: string | undefined;
let writeTimer: NodeJS.Timeout | null = null;
let initialized = false;
let version = 0;
let persistedVersion = 0;
let pendingWrite: Promise<void> | undefined;
type DeleteTransaction = { commit: () => void; rollback: () => void };
let prepareDeletion: ((items: WorkItem[]) => DeleteTransaction) | undefined;
export function setWorkItemDeletionHandler(
  handler: typeof prepareDeletion,
): void {
  prepareDeletion = handler;
}

function commitDeletion(items: WorkItem[], next: Map<string, WorkItem>): void {
  const transaction = prepareDeletion?.(items);
  try {
    commitWorkItems(next);
  } catch (error) {
    transaction?.rollback();
    throw error;
  }
  transaction?.commit();
  for (const item of items) projectChanges.notify(item.id);
}

function scheduleWrite(delay = 800) {
  if (writeTimer || pendingWrite) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    const failed = (error: unknown) => {
      console.error('[workItemStore] Failed to persist task progress:', error);
      scheduleWrite(5000);
    };
    try {
      if (storageFile) {
        void persistSnapshot().then(() => {
          if (persistedVersion !== version) scheduleWrite();
        }, failed);
      } else flushWorkItemStore();
    } catch (error) {
      failed(error);
    }
  }, delay);
  writeTimer.unref?.();
}

function clearWriteTimer() {
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
}

function persistSnapshot() {
  if (pendingWrite) return pendingWrite;
  const target = storageFile!;
  const revision = version;
  const write = (async () => {
    const temporary = await prepareStoredJson(
      target,
      Array.from(workItems.values()),
    );
    try {
      // A synchronous edit or deletion may have committed while the worker
      // prepared this file. Only publish snapshots newer than the disk state.
      if (revision > persistedVersion) {
        fs.renameSync(temporary, target);
        persistedVersion = revision;
      }
    } finally {
      await fs.promises.rm(temporary, { force: true });
    }
  })();
  const finished = write.finally(() => {
    pendingWrite = undefined;
  });
  pendingWrite = finished;
  return finished;
}

export function flushWorkItemStore(): void | Promise<void> {
  if (!initialized || persistedVersion === version) return;
  if (!storageFile) {
    store.set(WORK_ITEMS_KEY, Array.from(workItems.values()));
    persistedVersion = version;
    clearWriteTimer();
    return;
  }
  clearWriteTimer();
  const requiredVersion = version;
  return (async () => {
    try {
      while (persistedVersion < requiredVersion) await persistSnapshot();
      if (persistedVersion !== version) scheduleWrite();
    } catch (error) {
      scheduleWrite(5000);
      throw error;
    }
  })();
}

function commitWorkItems(next: Map<string, WorkItem>): void {
  assertTaskStorageWritable();
  const items = Array.from(next.values());
  if (storageFile) writeJson(storageFile, items);
  else store.set(WORK_ITEMS_KEY, items);
  workItems = next;
  persistedVersion = ++version;
  clearWriteTimer();
}

function readMigrationVersion(): number {
  const version = store.get(MIGRATION_VERSION_KEY);
  return typeof version === 'number' ? version : 0;
}

function runMigrationIfNeeded(stored: WorkItem[]): WorkItem[] {
  const migrationVersion = readMigrationVersion();
  if (migrationVersion >= WORK_ITEM_MIGRATION_VERSION || stored.length)
    return stored;

  const taskProjects = (store.get('taskProjects') as TaskProject[]) || [];
  const proofreadTasks = (store.get('proofreadTasks') as ProofreadTask[]) || [];
  const legacyTasks = store.get('tasks');

  let mergedTaskProjects = [...taskProjects];
  if (
    Array.isArray(legacyTasks) &&
    legacyTasks.length > 0 &&
    mergedTaskProjects.length === 0
  ) {
    const now = Date.now();
    mergedTaskProjects = [
      {
        id: `legacy-${now}`,
        name: buildTaskName(legacyTasks as IFiles[]),
        taskType:
          (store.get('userConfig')?.taskType as TaskProject['taskType']) ||
          'generateAndTranslate',
        files: legacyTasks as IFiles[],
        createdAt: now,
        updatedAt: now,
      },
    ];
  }

  if (!mergedTaskProjects.length && !proofreadTasks.length) return stored;

  const result = migrateLegacyStoresToWorkItems({
    taskProjects: mergedTaskProjects,
    proofreadTasks,
  });

  console.log(
    `[workItemStore] Migrated ${result.fromTaskProjects} taskProjects + ${result.fromProofreadTasks} proofreadTasks → ${result.items.length} workItems`,
  );
  return result.items;
}

export function initializeWorkItemStore(file?: string): void {
  storageFile = file;
  const independent = file ? readJson<WorkItem[]>(file) : null;
  if (independent !== null && !Array.isArray(independent))
    throw new Error('WORK_ITEM_STORAGE_INVALID');
  const legacy = independent === null ? store.get(WORK_ITEMS_KEY) : undefined;
  const stored =
    independent ?? runMigrationIfNeeded(Array.isArray(legacy) ? legacy : []);
  workItems = new Map(stored.map((item) => [item.id, item]));
  applyInterruptedMarkToWorkItems();
  if (file) {
    commitWorkItems(workItems);
    // A restart between the two writes reads the successfully migrated file.
    if (store.has(WORK_ITEMS_KEY)) store.delete(WORK_ITEMS_KEY);
    if (readMigrationVersion() < WORK_ITEM_MIGRATION_VERSION)
      store.set(MIGRATION_VERSION_KEY, WORK_ITEM_MIGRATION_VERSION);
  } else {
    // In-memory hosts use their injected store for synchronous transactions.
    store.set({
      [WORK_ITEMS_KEY]: Array.from(workItems.values()),
      [MIGRATION_VERSION_KEY]: WORK_ITEM_MIGRATION_VERSION,
    });
    persistedVersion = ++version;
  }
  initialized = true;
}

export function getWorkItems(): WorkItem[] {
  return Array.from(workItems.values()).sort(
    (a, b) => b.updatedAt - a.updatedAt,
  );
}

export function getWorkItemById(id: string): WorkItem | null {
  return workItems.get(id) ?? null;
}

export function saveWorkItem(
  item: WorkItem,
  options: { durable?: boolean } = {},
): WorkItem {
  assertTaskStorageWritable();
  const now = Date.now();
  const next: WorkItem = normalizeProofreadStatus({
    ...structuredClone(item),
    updatedAt: item.updatedAt || now,
    createdAt: item.createdAt || now,
  });

  if (options.durable) {
    commitWorkItems(new Map(workItems).set(item.id, next));
  } else {
    workItems.set(item.id, next);
    version++;
    scheduleWrite();
  }
  projectChanges.notify(item.id);
  return structuredClone(next);
}

export function deleteWorkItem(id: string): boolean {
  const item = workItems.get(id);
  if (!item) return false;
  const remaining = new Map(workItems);
  remaining.delete(id);
  commitDeletion([item], remaining);
  return true;
}

export function renameWorkItem(id: string, name: string): WorkItem | null {
  const item = getWorkItemById(id);
  const trimmed = name.trim();
  if (!item || !trimmed) return item;

  return saveWorkItem(
    { ...item, name: trimmed, updatedAt: Date.now() },
    { durable: true },
  );
}

export function clearAllWorkItems(): void {
  if (!workItems.size) return;
  commitDeletion(Array.from(workItems.values()), new Map());
}
