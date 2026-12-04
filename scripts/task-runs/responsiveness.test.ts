import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { TaskChanges, waitForTaskChange } from '../../main/helpers/taskChanges';
import { createTaskRunStore } from '../../main/helpers/taskRuns/store';
import { createTaskRunService } from '../../main/helpers/taskRuns/service';
import { withSdkRequestOptions } from '../../main/service/sdkRequestOptions';

test('settled SDK requests release the run signal and pending requests still cancel', async () => {
  const controller = new AbortController();
  const options = { signal: controller.signal };
  for (let i = 0; i < 20; i++) {
    await withSdkRequestOptions(options, async ({ signal }) => {
      signal!.addEventListener('abort', () => {}); // The SDK retains this listener.
    });
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  }

  const pending = withSdkRequestOptions(
    options,
    ({ signal }) =>
      new Promise((_, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason));
      }),
  );
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('a task waiter cleans up on disconnect, deadline or completion', async (t) => {
  const changes = new TaskChanges();
  const read = t.mock.fn<() => string | undefined>(() => undefined);
  const controller = new AbortController();
  const options = {
    subscribe: (listener: () => void) => changes.subscribe('job', listener),
    read,
  };
  const pending = waitForTaskChange({ ...options, signal: controller.signal });
  changes.notify('another-job');
  assert.equal(read.mock.callCount(), 1);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  changes.notify('job');
  assert.equal(read.mock.callCount(), 1);

  const result = await waitForTaskChange({
    ...options,
    timeout: { ms: 5, read: () => 'running' },
  });
  assert.equal(result, 'running');
  changes.notify('job');
  assert.equal(read.mock.callCount(), 2);

  let status: string | undefined;
  const completed = waitForTaskChange({ ...options, read: () => status });
  status = 'completed';
  changes.notify('job');
  assert.equal(await completed, 'completed');
});

test('a slow or failed stage commit stays private and preserves newer activity in other files', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smartsub-slow-commit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createTaskRunStore(root);
  const service = createTaskRunService(store);
  const { runId } = await service.accept({
    projectId: 'project',
    requestId: 'request',
    config: { taskType: 'generateOnly' },
    resolvedConfig: {},
    files: ['one', 'two'].map((uuid) => ({
      uuid,
      filePath: `/${uuid}.wav`,
      fileName: uuid,
      fileExtension: '.wav',
      directory: '/',
    })),
  });
  const first = await service.beginStage(
    'project',
    runId,
    'one',
    'prepareInput',
  );
  const second = await service.beginStage(
    'project',
    runId,
    'two',
    'prepareInput',
  );
  const original = store.writeAsync;
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const write = t.mock.method(store, 'writeAsync', async (run) => {
    await delayed;
    throw new Error('ENOSPC');
  });
  const finish = () =>
    service.finishStage(first, { outcome: 'executed', artifacts: [] });
  const attempt = finish();
  assert.equal(
    service.get('project')!.files[0].stages.prepareInput!.status,
    'running',
  );
  service.progress({ ...second, sequence: 5, progress: 65 });
  release();
  await assert.rejects(attempt, /ENOSPC/);
  assert.equal(
    service.get('project')!.files[1].stages.prepareInput!.progress,
    65,
  );
  assert.equal(
    store.read('project', runId)!.files[0].stages.prepareInput!.status,
    'running',
  );
  write.mock.restore();

  let accept!: () => void;
  const queued = new Promise<void>((resolve) => {
    accept = resolve;
  });
  store.writeAsync = async (run) => {
    await queued;
    await original(run);
  };
  const retry = finish();
  service.progress({ ...second, sequence: 6, progress: 85 });
  accept();
  assert.equal(await retry, true);
  const run = service.get('project')!;
  assert.equal(run.files[0].stages.prepareInput!.status, 'succeeded');
  assert.equal(run.files[1].stages.prepareInput!.progress, 85);
  assert.equal(
    service.progress({ ...first, sequence: 99, progress: 10 }),
    false,
  );
  await service.flushProgress();
  assert.equal(
    store.read('project', runId)!.files[1].stages.prepareInput!.progress,
    85,
  );
});
