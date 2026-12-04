import { createHash, randomUUID } from 'node:crypto';
import type { IFiles } from '../../../types';
import {
  TASK_RUN_SCHEMA_VERSION,
  buildFileStagePlan,
  isRunLocked,
  hasPendingTaskReview,
  type TaskRun,
  type TaskDraft,
  type AttemptToken,
  type StageRun,
  type StageId,
  type StageOutcome,
  type StageArtifact,
} from '../../../types/taskRun';
import type { TaskRunStore } from './store';
import { assertTaskResultsSaved, assertTaskRunResultEditable } from './access';

const TERMINAL_RUN_CACHE_LIMIT = 32;

export function stableJson(value: any): string {
  if (Array.isArray(value))
    return `[${value.map((v) => stableJson(v) ?? 'null').join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
export const digestValue = (value: unknown) =>
  createHash('sha256').update(stableJson(value)).digest('hex');
export function assertValidRunInput(input: {
  projectId: string;
  requestId: string;
  files: IFiles[];
  config: Record<string, any>;
}) {
  if (
    !input.projectId ||
    !input.requestId ||
    !input.files?.length ||
    input.files.some(
      (file) =>
        !file?.uuid || typeof file.filePath !== 'string' || !file.filePath,
    ) ||
    !['generateOnly', 'generateAndTranslate', 'translateOnly'].includes(
      input.config?.taskType,
    ) ||
    new Set(input.files.map((file) => file.uuid)).size !== input.files.length
  )
    throw new Error('TASK_SUBMISSION_INVALID');
}
export function createTaskRunService(
  store: TaskRunStore,
  options: {
    onChange?: (run: TaskRun) => void;
    onProgress?: (run: TaskRun) => void;
  } = {},
) {
  const latestRuns = new Map<string, TaskRun>();
  const recentTerminalRuns = new Set<string>();
  const summaries = new Map<
    string,
    Pick<TaskRun, 'runId' | 'status' | 'createdAt' | 'revision'> & {
      pendingReview: boolean;
    }
  >();
  const progressViews = new Map<string, TaskRun>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const notificationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const writes = new Map<string, Promise<unknown>>();
  let indexed = false;
  let storageGeneration = store.generation();

  function serialize<T>(
    projectId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = writes.get(projectId);
    const result = previous ? previous.then(operation, operation) : operation();
    writes.set(projectId, result);
    const done = () => {
      if (writes.get(projectId) === result) writes.delete(projectId);
    };
    void result.then(done, done);
    return result;
  }

  function remember(run: TaskRun) {
    const id = run.projectId;
    summaries.set(id, {
      runId: run.runId,
      status: run.status,
      createdAt: run.createdAt,
      revision: run.revision,
      pendingReview: hasPendingTaskReview(run),
    });
    latestRuns.set(id, run);
    recentTerminalRuns.delete(id);
    if (!isRunLocked(run)) {
      recentTerminalRuns.add(id);
      if (recentTerminalRuns.size > TERMINAL_RUN_CACHE_LIMIT) {
        const oldest = recentTerminalRuns.values().next().value!;
        recentTerminalRuns.delete(oldest);
        latestRuns.delete(oldest);
      }
    }
  }

  function summary(projectId: string) {
    if (storageGeneration !== store.generation()) {
      latestRuns.clear();
      recentTerminalRuns.clear();
      summaries.clear();
      for (const id of progressViews.keys()) clearProgress(id);
      indexed = false;
      storageGeneration = store.generation();
    }
    if (!indexed && !summaries.has(projectId)) {
      const stored = store.list(projectId)[0];
      if (stored) remember(stored);
    }
    return summaries.get(projectId);
  }

  function get(projectId: string, runId?: string) {
    const current = summary(projectId);
    const selected = runId ?? current?.runId;
    if (!selected) return null;
    const run = progressViews.get(projectId) ?? latestRuns.get(projectId);
    if (run?.runId === selected) return structuredClone(run);
    const stored = store.read(projectId, selected);
    if (stored && selected === current?.runId) {
      remember(stored);
      return structuredClone(stored);
    }
    return stored;
  }

  function clearProgress(projectId: string) {
    progressViews.delete(projectId);
    clearTimeout(timers.get(projectId));
    timers.delete(projectId);
    clearTimeout(notificationTimers.get(projectId));
    notificationTimers.delete(projectId);
  }

  async function save(run: TaskRun, notify = true) {
    const beforeWrite = progressViews.get(run.projectId)?.revision ?? -1;
    run.revision = Math.max(run.revision, beforeWrite) + 1;
    run.updatedAt = Date.now();
    await store.writeAsync(run);
    remember(run);
    const pending = progressViews.get(run.projectId);
    clearProgress(run.projectId);

    // Progress from another running file can arrive while this commit is on
    // disk. Retain it only for attempts still owned by the committed run.
    let view = run;
    if (
      pending &&
      pending.runId === run.runId &&
      pending.revision > beforeWrite
    ) {
      const liveFiles = new Map(
        pending.files.map((file) => [file.fileId, file]),
      );
      let changed = false;
      view = structuredClone(run);
      for (const file of view.files) {
        const live = liveFiles.get(file.fileId);
        for (const stage of Object.values(file.stages)) {
          const update = live?.stages[stage.id];
          if (
            stage.status !== 'running' ||
            update?.attemptId !== stage.attemptId
          )
            continue;
          if (update.sequence > stage.sequence) {
            stage.sequence = update.sequence;
            stage.progress = update.progress;
            changed = true;
          }
          if (live.projection.taskActivity !== undefined) {
            file.projection.taskActivity = live.projection.taskActivity;
            changed = true;
          }
        }
      }
      if (changed) {
        view.revision = Math.max(view.revision, pending.revision);
        publishProgress(view);
      } else view = run;
    }
    if (notify) options.onChange?.(structuredClone(view));
    return structuredClone(view);
  }

  function saveProgress(projectId: string) {
    return serialize(projectId, async () => {
      const pending = progressViews.get(projectId);
      if (pending) await save(structuredClone(pending), false);
    });
  }

  function publishProgress(run: TaskRun) {
    run.revision++;
    run.updatedAt = Date.now();
    progressViews.set(run.projectId, run);
    // Coalesce before cloning/projecting the whole batch, not just before IPC.
    // Hashing and concurrent engines can report many updates in one frame.
    if (!notificationTimers.has(run.projectId)) {
      const timer = setTimeout(() => {
        notificationTimers.delete(run.projectId);
        const pending = progressViews.get(run.projectId);
        if (!pending) return;
        try {
          options.onProgress?.(structuredClone(pending));
        } catch (error) {
          console.error('Task progress notification failed', error);
        }
      }, 200);
      timer.unref?.();
      notificationTimers.set(run.projectId, timer);
    }
    if (!timers.has(run.projectId)) {
      // Progress is advisory; stage results and commands still commit at once.
      const timer = setTimeout(() => {
        timers.delete(run.projectId);
        void saveProgress(run.projectId).catch((error) => {
          console.error('Task progress flush failed', error);
        });
      }, 2000);
      timer.unref?.();
      timers.set(run.projectId, timer);
    }
  }
  const active = (run: TaskRun) =>
    run.files.some((file) =>
      Object.values(file.stages).some((stage) => stage.status === 'running'),
    );
  function aggregate(run: TaskRun) {
    const stages = run.files.flatMap((file) => Object.values(file.stages));
    if (run.status === 'cancelling') {
      if (!active(run)) run.status = 'cancelled';
      return;
    }
    if (run.status === 'pausing' || run.status === 'paused') {
      run.status = active(run) ? 'pausing' : 'paused';
      return;
    }
    if (active(run)) run.status = 'running';
    else if (
      run.files.some((file) =>
        Object.values(file.stages).some(
          (stage) =>
            stage.status === 'pending' &&
            stage.dependencies.every(
              (id) => file.stages[id]?.status === 'succeeded',
            ),
        ),
      )
    )
      run.status = 'queued';
    else if (stages.some((s) => s.status === 'waiting_review'))
      run.status = 'waiting_review';
    else if (stages.some((s) => s.status === 'failed')) run.status = 'failed';
    else if (stages.some((s) => s.status === 'interrupted'))
      run.status = 'interrupted';
    else if (stages.every((s) => s.status === 'succeeded'))
      run.status = 'succeeded';
    else run.status = 'queued';
  }
  function owned(
    token: AttemptToken,
    reuseProgress = false,
  ): { run: TaskRun; stage: StageRun } | null {
    // Only progress callbacks mutate this unpublished working copy. Durable
    // transitions/public readers retain independent copies for write failures.
    const run =
      (reuseProgress && progressViews.get(token.projectId)) ||
      get(token.projectId);
    if (!run || run.runId !== token.runId) return null;
    const stage = run.files.find((f) => f.fileId === token.fileId)?.stages[
      token.stageId
    ];
    return stage?.attemptId === token.attemptId && stage.status === 'running'
      ? { run, stage }
      : null;
  }
  return {
    get,
    summary,
    list: store.listAsync,
    getHistorical: store.readAsync,
    isWriting: (projectId: string) => writes.has(projectId),
    hasWrites: () => writes.size > 0,
    forget(projectId: string) {
      clearProgress(projectId);
      latestRuns.delete(projectId);
      recentTerminalRuns.delete(projectId);
      summaries.delete(projectId);
    },
    async flushProgress() {
      // A running engine can keep reporting advisory progress during quit.
      // Flush the current work and one checkpoint without waiting for silence.
      await Promise.all(writes.values());
      await Promise.all([...progressViews.keys()].map(saveProgress));
    },
    importLegacyResult(input: {
      projectId: string;
      config: Record<string, any>;
      files: IFiles[];
      createdAt: number;
      status: TaskRun['status'];
    }) {
      return serialize(input.projectId, async () => {
        if (summary(input.projectId)) return;
        const run: TaskRun = {
          schemaVersion: TASK_RUN_SCHEMA_VERSION,
          projectId: input.projectId,
          runId: `legacy-${randomUUID()}`,
          requestId: `legacy:${input.projectId}`,
          requestFingerprint: digestValue(input),
          legacy: { configurationComplete: false },
          config: structuredClone(input.config),
          resolvedConfig: {},
          status: input.status,
          revision: 0,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
          commands: {},
          files: input.files.map((file) => ({
            fileId: file.uuid,
            input: structuredClone(file),
            projection: structuredClone(file),
            stages: Object.fromEntries(
              buildFileStagePlan(file, input.config).map((id, index, ids) => [
                id,
                {
                  id,
                  version: 0,
                  dependencies: index ? [ids[index - 1]] : [],
                  status:
                    (file as any)[id] === 'done'
                      ? 'succeeded'
                      : (file as any)[id] === 'error'
                        ? 'failed'
                        : 'pending',
                  sequence: 0,
                  progress: (file as any)[id] === 'done' ? 100 : 0,
                  artifacts: [],
                },
              ]),
            ),
          })),
        };
        // Legacy history is read-only and must never replace the live WorkItem projection.
        await store.writeAsync(run);
        remember(run);
        return structuredClone(run);
      });
    },
    accept(input: {
      projectId: string;
      requestId: string;
      name?: string;
      config: Record<string, any>;
      resolvedConfig: Record<string, any>;
      files: IFiles[];
    }) {
      assertValidRunInput(input);
      return serialize(input.projectId, async () => {
        // Replay identity is the request, not today's mutable global defaults.
        const fingerprint = digestValue({
          config: input.config,
          files: input.files,
        });
        const runs = await store.listAsync(input.projectId);
        const previous = runs.find((run) => run.requestId === input.requestId);
        if (previous) {
          if (previous.requestFingerprint !== fingerprint)
            throw new Error('TASK_REQUEST_CONFLICT');
          return { runId: previous.runId, duplicate: true };
        }
        if (runs.some(isRunLocked)) throw new Error('TASK_RUN_BUSY');
        const now = Math.max(Date.now(), (runs[0]?.createdAt || 0) + 1);
        const run: TaskRun = {
          schemaVersion: TASK_RUN_SCHEMA_VERSION,
          projectId: input.projectId,
          runId: randomUUID(),
          name: input.name?.trim() || undefined,
          previousRunId: runs[0]?.runId,
          requestId: input.requestId,
          requestFingerprint: fingerprint,
          config: structuredClone(input.config),
          resolvedConfig: structuredClone(input.resolvedConfig),
          status: 'queued',
          revision: 0,
          createdAt: now,
          updatedAt: now,
          commands: {},
          files: input.files.map((file) => {
            const plan = buildFileStagePlan(file, input.config);
            return {
              fileId: file.uuid,
              input: structuredClone(file),
              projection: structuredClone(file),
              stages: Object.fromEntries(
                plan.map((id, i) => [
                  id,
                  {
                    id,
                    // Version 2 retains rendered source SRT and provider filenames.
                    version: id === 'exportSubtitle' ? 2 : 1,
                    dependencies: i ? [plan[i - 1]] : [],
                    status: 'pending',
                    progress: 0,
                    sequence: 0,
                    artifacts: [],
                  },
                ]),
              ),
            };
          }),
        };
        await save(run);
        return { runId: run.runId, duplicate: false };
      });
    },
    getDraft: store.readDraft,
    saveDraft(input: {
      projectId: string;
      expectedDraftRevision: number;
      config: Record<string, any>;
      files: IFiles[];
    }): Promise<TaskDraft> {
      return serialize(input.projectId, async () => {
        if (isRunLocked(summary(input.projectId)))
          throw new Error('TASK_CONFIG_BUSY');
        const previous = store.readDraft(input.projectId);
        if ((previous?.revision || 0) !== input.expectedDraftRevision)
          throw new Error('TASK_DRAFT_CONFLICT');
        const draft = structuredClone({
          revision: input.expectedDraftRevision + 1,
          basedOnRunId: summary(input.projectId)?.runId,
          config: input.config,
          files: input.files,
        });
        store.writeDraft(input.projectId, draft);
        return draft;
      });
    },
    command(input: {
      projectId: string;
      expectedRunId: string;
      requestId: string;
      command: 'pause' | 'resume' | 'cancel' | 'retry';
    }) {
      return serialize(input.projectId, async () => {
        const run = get(input.projectId);
        if (!run || run.runId !== input.expectedRunId)
          throw new Error('TASK_RUN_CONFLICT');
        if (run.legacy) throw new Error('TASK_HISTORY_READ_ONLY');
        if (input.command === 'resume' || input.command === 'retry')
          assertTaskResultsSaved(
            run.files.map((file) => file.projection.proofreadDataFile),
          );
        const fingerprint = digestValue(input);
        if (run.commands[input.requestId]) {
          if (run.commands[input.requestId].fingerprint !== fingerprint)
            throw new Error('TASK_REQUEST_CONFLICT');
          return run;
        }
        if (input.command === 'pause') {
          if (
            !['queued', 'running', 'preparing', 'pausing', 'paused'].includes(
              run.status,
            )
          )
            throw new Error('TASK_COMMAND_INVALID');
          run.status = active(run) ? 'pausing' : 'paused';
        } else if (input.command === 'resume') {
          if (run.status !== 'paused') throw new Error('TASK_COMMAND_INVALID');
          run.status = 'queued';
          aggregate(run);
        } else if (input.command === 'retry') {
          if (!['failed', 'interrupted'].includes(run.status))
            throw new Error('TASK_COMMAND_INVALID');
          for (const file of run.files)
            for (const stage of Object.values(file.stages))
              if (['failed', 'interrupted'].includes(stage.status)) {
                stage.status = 'pending';
                stage.attemptId = undefined;
                stage.error = undefined;
                stage.progress = 0;
                stage.sequence = 0;
              }
          run.status = 'queued';
        } else {
          if (!isRunLocked(run)) throw new Error('TASK_COMMAND_INVALID');
          run.status = active(run) ? 'cancelling' : 'cancelled';
        }
        run.commands[input.requestId] = { fingerprint };
        return save(run);
      });
    },
    beginStage(
      projectId: string,
      runId: string,
      fileId: string,
      stageId: StageId,
    ): Promise<AttemptToken> {
      return serialize(projectId, async () => {
        const run = get(projectId);
        if (!run || run.runId !== runId) throw new Error('TASK_RUN_CONFLICT');
        if (run.legacy) throw new Error('TASK_HISTORY_READ_ONLY');
        if (['paused', 'pausing'].includes(run.status))
          throw new Error('TASK_RUN_PAUSED');
        if (
          !['queued', 'running', 'preparing', 'waiting_review'].includes(
            run.status,
          )
        )
          throw new Error('TASK_RUN_NOT_RUNNABLE');
        const file = run.files.find((f) => f.fileId === fileId);
        const stage = file?.stages[stageId];
        if (
          !stage ||
          stage.status !== 'pending' ||
          stage.dependencies.some(
            (id) => file.stages[id]?.status !== 'succeeded',
          )
        )
          throw new Error('TASK_STAGE_NOT_READY');
        stage.status = 'running';
        stage.attemptId = randomUUID();
        stage.sequence = 0;
        stage.progress = 0;
        run.status = 'running';
        await save(run);
        return {
          projectId,
          runId,
          fileId,
          stageId,
          attemptId: stage.attemptId,
        };
      });
    },
    progress(input: AttemptToken & { sequence: number; progress: number }) {
      const found = owned(input, true);
      if (
        !found ||
        input.sequence <= found.stage.sequence ||
        found.run.status === 'cancelling'
      )
        return false;
      found.stage.sequence = input.sequence;
      found.stage.progress = Math.max(0, Math.min(100, input.progress));
      publishProgress(found.run);
      return true;
    },
    activity(token: AttemptToken, activity: IFiles['taskActivity']) {
      const found = owned(token, true);
      if (!found) return false;
      found.run.files.find(
        (file) => file.fileId === token.fileId,
      )!.projection.taskActivity = structuredClone(activity);
      publishProgress(found.run);
      return true;
    },
    finishStage(
      token: AttemptToken,
      result: {
        outcome: StageOutcome;
        artifacts: StageArtifact[];
        fingerprint?: string;
        reason?: string;
        reusedFrom?: string;
        projection?: IFiles;
        inputDigest?: string;
        inputIdentity?: TaskRun['files'][number]['inputIdentity'];
      },
    ) {
      return serialize(token.projectId, async () => {
        const found = owned(token);
        if (!found) return false;
        if (found.run.status === 'cancelling') {
          found.stage.status = 'cancelled';
        } else {
          const { projection, inputDigest, inputIdentity, ...stageResult } =
            result;
          Object.assign(found.stage, structuredClone(stageResult), {
            status: 'succeeded',
            progress: 100,
          });
          const file = found.run.files.find(
            (file) => file.fileId === token.fileId,
          )!;
          if (projection)
            file.projection = structuredClone({
              ...projection,
              taskActivity: file.projection.taskActivity,
            });
          if (inputDigest) file.inputDigest = inputDigest;
          if (inputIdentity) file.inputIdentity = inputIdentity;
        }
        aggregate(found.run);
        await save(found.run);
        return true;
      });
    },
    failStage(token: AttemptToken, error: string) {
      return serialize(token.projectId, async () => {
        const found = owned(token);
        if (!found) return false;
        found.stage.status =
          found.run.status === 'cancelling' ? 'cancelled' : 'failed';
        found.stage.error = error;
        aggregate(found.run);
        await save(found.run);
        return true;
      });
    },
    checkpoint(token: AttemptToken, projection: IFiles) {
      return serialize(token.projectId, async () => {
        const found = owned(token);
        if (!found || found.run.status === 'cancelling') return false;
        found.run.files.find(
          (file) => file.fileId === token.fileId,
        )!.projection = structuredClone(projection);
        await save(found.run);
        return true;
      });
    },
    recordProofreadEdit(input: {
      projectId: string;
      runId: string;
      fileId: string;
      digest: string;
      translationFailures: IFiles['translationFailures'];
    }) {
      return serialize(input.projectId, async () => {
        const run = get(input.projectId);
        if (!run || run.runId !== input.runId)
          throw new Error('TASK_RUN_CONFLICT');
        const file = run.files.find((file) => file.fileId === input.fileId);
        if (!file) throw new Error('TASK_FILE_NOT_FOUND');
        assertTaskRunResultEditable(run, file);
        file.projection.translationFailures = structuredClone(
          input.translationFailures,
        );
        (file.projection as any).manualProofreadRevision = input.digest;
        return save(run);
      });
    },
    waitForReview(token: AttemptToken, projection: IFiles, revision: string) {
      return serialize(token.projectId, async () => {
        const found = owned(token);
        if (!found) return false;
        found.stage.status =
          found.run.status === 'cancelling' ? 'cancelled' : 'waiting_review';
        found.stage.approvalRevision = revision;
        found.run.files.find(
          (file) => file.fileId === token.fileId,
        )!.projection = structuredClone(projection);
        aggregate(found.run);
        await save(found.run);
        return true;
      });
    },
    releaseReview(input: {
      projectId: string;
      runId: string;
      fileId: string;
      stageId: StageId;
      revision: string;
      projection: IFiles;
    }) {
      return serialize(input.projectId, async () => {
        const run = get(input.projectId);
        if (
          !run ||
          run.runId !== input.runId ||
          !isRunLocked(run) ||
          ['cancelling', 'pausing', 'paused'].includes(run.status)
        )
          throw new Error('TASK_RUN_CONFLICT');
        const file = run.files.find((file) => file.fileId === input.fileId);
        const stage = file?.stages[input.stageId];
        if (!stage || stage.status !== 'waiting_review')
          throw new Error('TASK_REVIEW_NOT_READY');
        if (stage.approvalRevision !== input.revision)
          throw new Error('TASK_REVIEW_CONFLICT');
        stage.status = 'succeeded';
        stage.outcome = 'executed';
        stage.progress = 100;
        stage.fingerprint = digestValue({
          revision: input.revision,
          approval: input.projection,
        });
        file.projection = structuredClone(input.projection);
        aggregate(run);
        return save(run);
      });
    },
    async recover(runs = store.all({ skipUnsupported: true })) {
      const latest = new Map<string, TaskRun>();
      for (const run of runs) {
        const current = latest.get(run.projectId);
        if (
          !current ||
          current.createdAt < run.createdAt ||
          (current.createdAt === run.createdAt &&
            current.revision < run.revision)
        )
          latest.set(run.projectId, run);
      }
      for (const run of latest.values()) remember(run);
      indexed = true;
      for (const stored of runs) {
        if (
          !['preparing', 'queued', 'running', 'pausing', 'cancelling'].includes(
            stored.status,
          )
        )
          continue;
        const run = structuredClone(stored);
        const cancelling = run.status === 'cancelling';
        for (const file of run.files)
          for (const stage of Object.values(file.stages))
            if (stage.status === 'running') {
              stage.status = cancelling ? 'cancelled' : 'interrupted';
              stage.error = 'TASK_INTERRUPTED';
            }
        run.status = cancelling
          ? 'cancelled'
          : run.status === 'pausing'
            ? 'paused'
            : 'interrupted';
        if (latest.get(run.projectId)?.runId === run.runId) {
          await save(run);
          latest.set(run.projectId, run);
        } else {
          run.revision++;
          run.updatedAt = Date.now();
          await store.writeAsync(run);
        }
      }
      return [...latest.values()];
    },
  };
}
export type TaskRunService = ReturnType<typeof createTaskRunService>;
