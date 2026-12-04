import { setImmediate } from 'node:timers';
import fs from 'fs';
import path from 'path';
import { randomUUID, createHash } from 'crypto';
import { app } from 'electron';
import type {
  AutomationContext,
  AutomationJob,
  ArtifactRef,
} from '../../types/automation';
import { taskSubmissionKey } from '../../types/taskSubmission';
import { redact, safeMessage } from '../../automation/redact';
import { createServiceEvent } from './events';
import { subscribeJobProgress } from './progress';
import { TaskChanges, waitForTaskChange } from '../helpers/taskChanges';
import {
  readStoredJson,
  removeStoredJson,
  writeStoredJson,
} from '../helpers/jsonStorage';

export class JobFailure extends Error {
  constructor(
    message: string,
    readonly result: unknown,
  ) {
    super(message);
  }
}
function fingerprint(operation: string, input: any) {
  return createHash('sha256')
    .update(taskSubmissionKey({ operation, input }))
    .digest('hex');
}

export const terminal = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);
const inputPaths = new Set([
  'filePath',
  'videoPath',
  'subtitlePath',
  'sourcePath',
  'primaryPath',
  'secondaryPath',
  'tempAudioFile',
  'wordTimelineFile',
]);

export async function collectArtifacts(value: unknown): Promise<ArtifactRef[]> {
  const candidates = new Set<string>();
  function visit(entry: unknown, key = '') {
    if (
      typeof entry === 'string' &&
      /(?:path|file|files|data)$/i.test(key) &&
      !inputPaths.has(key) &&
      path.isAbsolute(entry)
    )
      candidates.add(entry);
    else if (Array.isArray(entry)) entry.forEach((child) => visit(child, key));
    else if (entry && typeof entry === 'object')
      Object.entries(entry).forEach(([name, child]) => visit(child, name));
  }
  visit(value);
  const files = [...candidates];
  const found: ArtifactRef[] = [];
  for (let index = 0; index < files.length; index += 16) {
    const batch = files.slice(index, index + 16);
    const stats = await Promise.all(
      batch.map((file) => fs.promises.stat(file).catch(() => null)),
    );
    for (const [offset, file] of batch.entries())
      if (stats[offset]?.isFile())
        found.push({ kind: path.extname(file).slice(1) || 'file', path: file });
  }
  return found;
}

export class JobStore {
  private jobs = new Map<string, AutomationJob>();
  private requests = new Map<string, AutomationJob>();
  private accepting = new Map<
    string,
    { fingerprint: string; job: Promise<AutomationJob> }
  >();
  private active = new Map<
    string,
    {
      controller: AbortController;
      cancel?: () => void | Promise<void>;
      settling?: boolean;
    }
  >();
  private discarding = new Set<string>();
  private writes = new Map<string, Promise<void>>();
  private dirtyProgress = new Set<AutomationJob>();
  readonly changes = new TaskChanges();
  private directory = path.join(app.getPath('userData'), 'automation', 'jobs');
  readonly ready = this.load();

  constructor(private readonly onChange?: (job: AutomationJob) => void) {}

  private async load() {
    await fs.promises.mkdir(this.directory, { recursive: true, mode: 0o700 });
    for (const name of await fs.promises.readdir(this.directory)) {
      if (!/^[\w-]+\.json$/.test(name)) continue;
      const job = await readStoredJson<AutomationJob>(
        path.join(this.directory, name),
      );
      if (!job?.id || !job.operation || name !== `${job.id}.json`)
        throw new Error('Invalid automation job receipt');
      if (!terminal.has(job.status) && job.status !== 'review')
        await this.save(job, {
          status: 'interrupted',
          error: {
            code: 'TASK_INTERRUPTED',
            message:
              'Backend restarted. Inspect artifacts before explicitly retrying.',
          },
          actions: ['retry'],
        });
      this.remember(job);
    }
  }

  private remember(job: AutomationJob) {
    this.jobs.set(job.id, job);
    if (job.requestId) {
      const previous = this.requests.get(job.requestId);
      if (!previous || previous.createdAt < job.createdAt)
        this.requests.set(job.requestId, job);
    }
  }

  receiptPath(id: string) {
    return path.join(this.directory, `${id}.json`);
  }

  save(job: AutomationJob, patch: Partial<AutomationJob> = {}, notify = true) {
    const commit = async () => {
      const update = { ...patch, updatedAt: Date.now() };
      this.dirtyProgress.delete(job);
      await writeStoredJson(
        this.receiptPath(job.id),
        redact({ ...job, ...update }),
      );
      Object.assign(job, update);
      if (notify) {
        this.changes.notify(job.id);
        this.onChange?.(job);
      }
    };
    const previous = this.writes.get(job.id);
    const write = previous ? previous.then(commit, commit) : commit();
    this.writes.set(job.id, write);
    const done = () => {
      if (this.writes.get(job.id) === write) this.writes.delete(job.id);
    };
    void write.then(done, done);
    return write;
  }

  async flush() {
    const progress = [...this.dirtyProgress].filter((job) =>
      this.isActive(job.id),
    );
    await Promise.all([
      ...this.writes.values(),
      ...progress.map((job) => this.save(job)),
    ]);
  }

  get(id: string) {
    return this.jobs.get(id);
  }
  list() {
    return [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
  }
  busy() {
    return this.active.size > 0 || this.writes.size > 0;
  }
  isActive(id: string) {
    return this.active.has(id);
  }
  resume(id: string, execute: (ctx: AutomationContext) => Promise<any>) {
    const job = this.get(id);
    if (!job) throw new Error('TASK_NOT_FOUND');
    if (this.active.has(id)) return;
    this.run(job, execute);
  }
  async delete(id: string) {
    const job = this.get(id);
    if (!job) throw new Error('TASK_NOT_FOUND');
    if (this.active.has(id) || job.status === 'review')
      throw new Error('TASK_BUSY');
    await this.discard(id);
    return { deleted: true };
  }
  async discard(id: string) {
    if (this.active.has(id) || this.discarding.has(id) || this.writes.has(id))
      throw new Error('TASK_BUSY');
    this.discarding.add(id);
    try {
      await removeStoredJson(this.receiptPath(id));
      const job = this.jobs.get(id);
      this.jobs.delete(id);
      if (job?.requestId && this.requests.get(job.requestId) === job) {
        this.requests.delete(job.requestId);
        const earlier = this.list().find(
          (entry) => entry.requestId === job.requestId,
        );
        if (earlier) this.requests.set(job.requestId, earlier);
      }
      this.changes.notify(id);
    } finally {
      this.discarding.delete(id);
    }
  }

  async submit(
    operation: string,
    input: any,
    execute: (ctx: AutomationContext) => Promise<any>,
  ): Promise<AutomationJob> {
    await this.ready;
    const digest = fingerprint(operation, input);
    const existing = this.lookupRequest(input.requestId, digest);
    if (existing) return existing;
    const job: AutomationJob = {
      id: randomUUID(),
      operation,
      status: 'queued',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      requestId: input.requestId,
      fingerprint: digest,
      artifacts: [],
      actions: [],
    };
    const accept = async () => {
      await this.save(job);
      this.remember(job);
      this.run(job, execute);
      return job;
    };
    const receipt = accept();
    if (job.requestId)
      this.accepting.set(job.requestId, { fingerprint: digest, job: receipt });
    try {
      return await receipt;
    } finally {
      if (job.requestId) this.accepting.delete(job.requestId);
    }
  }

  async replay(operation: string, input: any) {
    if (!input.requestId) return undefined;
    await this.ready;
    return this.lookupRequest(input.requestId, fingerprint(operation, input));
  }

  private lookupRequest(requestId: string | undefined, digest: string) {
    if (!requestId) return undefined;
    const pending = this.accepting.get(requestId);
    const existing = pending ?? this.requests.get(requestId);
    if (existing && existing.fingerprint !== digest)
      throw new Error('REQUEST_CONFLICT');
    return pending ? pending.job : this.requests.get(requestId);
  }

  private run(
    job: AutomationJob,
    execute: (ctx: AutomationContext) => Promise<any>,
  ) {
    const runtime: {
      controller: AbortController;
      cancel?: () => void | Promise<void>;
      settling?: boolean;
    } = { controller: new AbortController() };
    this.active.set(job.id, runtime);
    const updateProgress = (channel: string, ...args: any[]) => {
      job.progress = redact({ channel, data: args });
      this.dirtyProgress.add(job);
    };
    const event = createServiceEvent(updateProgress);
    const cleanupProgress = subscribeJobProgress(
      job.id,
      job.operation,
      updateProgress,
    );
    const ctx: AutomationContext = {
      jobId: job.id,
      event,
      signal: runtime.controller.signal,
      setCancel: (cancel) => {
        runtime.cancel = cancel;
        job.actions = ['cancel'];
        if (runtime.controller.signal.aborted) void cancel();
      },
      trackModelProgress: cleanupProgress.trackModel,
    };
    setImmediate(async () => {
      const outcome: Partial<AutomationJob> = {};
      try {
        await this.save(job, { status: 'running', error: undefined });
        const result = await execute(ctx);
        outcome.result = redact(result);
        outcome.artifacts = await collectArtifacts(result);
        outcome.status =
          runtime.controller.signal.aborted || result?.cancelled
            ? 'cancelled'
            : result?.status === 'review'
              ? 'review'
              : 'completed';
      } catch (error) {
        if (error instanceof JobFailure) {
          outcome.result = redact(error.result);
          outcome.artifacts = await collectArtifacts(error.result);
        }
        outcome.status = runtime.controller.signal.aborted
          ? 'cancelled'
          : 'failed';
        const message = safeMessage(
          error instanceof Error ? error.message : error,
        );
        outcome.error = {
          code: /^[A-Z_]+/.exec(message)?.[0] || 'PROCESSING_FAILED',
          message,
        };
      } finally {
        runtime.settling = true;
        cleanupProgress.dispose();
        outcome.actions =
          job.projectId && ['failed', 'interrupted'].includes(outcome.status!)
            ? ['retry']
            : [];
        try {
          await this.save(job, outcome, false);
        } catch (error) {
          job.status = 'failed';
          job.error = {
            code: 'JOB_STORAGE_FAILED',
            message: safeMessage(String(error)),
          };
          job.actions = job.projectId ? ['retry'] : [];
          console.error('Automation receipt could not be saved', error);
        } finally {
          this.active.delete(job.id);
          this.dirtyProgress.delete(job);
          this.changes.notify(job.id);
          this.onChange?.(job);
          event.sender.emit('destroyed');
        }
      }
    });
  }
  async cancel(id: string) {
    const job = this.get(id);
    if (!job) throw new Error('TASK_NOT_FOUND');
    const runtime = this.active.get(id);
    if (!runtime || runtime.settling || runtime.controller.signal.aborted)
      return job;
    if (!runtime.cancel)
      throw new Error(
        'CANCEL_UNSUPPORTED: This operation cannot currently be interrupted',
      );
    const saved = this.save(job, { status: 'cancelling' });
    runtime.controller.abort();
    await Promise.all([saved, runtime.cancel()]);
    return job;
  }
  wait(id: string, timeoutMs: number) {
    const read = () => {
      const job = this.get(id);
      if (!job) throw new Error('TASK_NOT_FOUND');
      return job;
    };
    return waitForTaskChange({
      subscribe: (listener) => this.changes.subscribe(id, listener),
      read: () => {
        const job = read();
        return terminal.has(job.status) || job.status === 'review'
          ? job
          : undefined;
      },
      timeout: { ms: timeoutMs, read },
    });
  }
}
