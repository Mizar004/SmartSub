import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron } from '@playwright/test';
import ffmpeg from 'ffmpeg-static';
import { execFileSync } from 'node:child_process';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'smartsub-responsive-'));
const profile = path.join(root, 'profile');
const reviewId = 'fixture-review';
const wave = path.join(root, 'sample.wav');
const historyJobs = 30;
const fileCount = 200;
let app;
let completedRequests = 0;

const provider = http.createServer(async (req, res) => {
  for await (const _chunk of req) {
    /* consume the upload */
  }
  await delay(80);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      text: 'Hello',
      segments: [{ start: 0, end: 0.6, text: 'Hello' }],
    }),
  );
  completedRequests++;
});

async function until(read, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`Timed out: ${label}`);
}

async function seedHistory() {
  const directory = path.join(profile, 'automation', 'jobs');
  await fs.mkdir(directory, { recursive: true });
  const projections = Array.from({ length: fileCount }, (_, index) => {
    const uuid = `file-${index}`;
    return {
      uuid,
      filePath: wave,
      fileName: `Fixture episode ${index}.wav`,
      extractSubtitle: 'done',
      stageRuns: Object.fromEntries(
        [
          'prepareInput',
          'extractAudio',
          'extractSubtitle',
          'exportSubtitle',
        ].map((id) => [
          id,
          {
            id,
            progress: 100,
            status: 'succeeded',
            artifacts: [],
          },
        ]),
      ),
    };
  });
  const workItems = [];
  for (let i = 0; i < historyJobs; i++) {
    const id = `history-${i}`;
    workItems.push({
      id,
      type: 'generateOnly',
      status: 'done',
      createdAt: i,
      updatedAt: i,
      pipelineFiles: projections,
    });
    await fs.writeFile(
      path.join(directory, `${id}.json`),
      JSON.stringify({
        id,
        operation: 'transcribe',
        status: 'completed',
        createdAt: i,
        updatedAt: i,
        result: { files: projections },
        actions: [],
        artifacts: [],
      }),
    );
  }
  // Exercise migration from an existing Electron-store profile.
  await fs.writeFile(
    path.join(profile, 'config.json'),
    JSON.stringify({
      settings: {
        language: 'en',
        checkUpdateOnStartup: false,
        useCustomTempDir: true,
        customTempDir: path.join(root, 'temp'),
      },
      workItems,
      workItemsMigrationVersion: 1,
    }),
  );
  const runId = 'review-run';
  const reviewDirectory = path.join(
    profile,
    'task-runs',
    createHash('sha256').update(reviewId).digest('hex'),
    runId,
  );
  await fs.mkdir(reviewDirectory, { recursive: true });
  await fs.writeFile(
    path.join(reviewDirectory, 'manifest.json'),
    JSON.stringify({
      schemaVersion: 1,
      projectId: reviewId,
      runId,
      requestId: 'review-request',
      requestFingerprint: 'fixture',
      config: { taskType: 'generateOnly' },
      resolvedConfig: {},
      createdAt: 1000,
      updatedAt: 1000,
      status: 'waiting_review',
      revision: 1,
      commands: {},
      files: [
        {
          fileId: 'review-file',
          input: { uuid: 'review-file', filePath: wave },
          projection: {
            uuid: 'review-file',
            filePath: wave,
            subtitleGate: 'review',
          },
          stages: {
            subtitleReview: {
              id: 'subtitleReview',
              status: 'waiting_review',
              artifacts: [],
            },
          },
        },
      ],
    }),
  );
  const receipt = path.join(directory, `${reviewId}.json`);
  await fs.writeFile(
    receipt,
    JSON.stringify({
      id: reviewId,
      projectId: reviewId,
      operation: 'transcribe',
      status: 'review',
      createdAt: 1000,
      updatedAt: 1000,
      actions: [],
      artifacts: [],
    }),
  );
  return receipt;
}

async function launch(background = false) {
  app = await _electron.launch({
    args: [
      '.',
      `--automation-data-dir=${profile}`,
      ...(background ? ['--automation-background'] : []),
    ],
    env: { ...process.env, NODE_ENV: 'production' },
  });
  const endpoint = await until(async () => {
    try {
      return JSON.parse(
        await fs.readFile(
          path.join(profile, 'automation', 'endpoint.json'),
          'utf8',
        ),
      );
    } catch {
      return null;
    }
  }, 'automation endpoint');
  const base = `http://127.0.0.1:${endpoint.port}`;
  const headers = {
    Authorization: `Bearer ${endpoint.token}`,
    'Content-Type': 'application/json',
  };
  const call = async (operation, args = {}) => {
    const res = await fetch(`${base}/call`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({ operation, args }),
    });
    const body = await res.json();
    assert.equal(body.ok, true, JSON.stringify(body.error));
    return body.result;
  };
  return {
    call,
    async health() {
      const start = performance.now();
      const res = await fetch(`${base}/health`, {
        headers,
        signal: AbortSignal.timeout(1000),
      });
      assert.ok(res.ok);
      await res.arrayBuffer();
      return performance.now() - start;
    },
  };
}

try {
  execFileSync(ffmpeg, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=16000:duration=0.8',
    '-c:a',
    'pcm_s16le',
    wave,
  ]);
  const reviewReceipt = await seedHistory();
  const receiptBefore = await fs.readFile(reviewReceipt, 'utf8');
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const { call, health } = await launch();
  const page = await app.firstWindow();
  await page.waitForFunction(() => Boolean(window.ipc));
  await health();
  for (let i = 0; i < 3; i++)
    assert.equal((await call('tasks.get', { id: reviewId })).status, 'review');
  assert.equal(await fs.readFile(reviewReceipt, 'utf8'), receiptBefore);
  const config = JSON.parse(
    await fs.readFile(path.join(profile, 'config.json'), 'utf8'),
  );
  assert.equal(config.workItems, undefined);
  assert.ok(
    JSON.parse(
      await fs.readFile(path.join(profile, 'work-items.json'), 'utf8'),
    ).some(
      (item) =>
        item.id === 'history-0' && item.pipelineFiles.length === fileCount,
    ),
  );

  // Hold the async native dialog open without requiring a display-specific
  // keyboard driver. A blocking quit prompt cannot serve any of these queries.
  await app.evaluate(({ dialog, BrowserWindow }) => {
    const original = dialog.showMessageBox;
    dialog.showMessageBox = (...args) => {
      if (/Tasks still running|仍有任务在运行/.test(args.at(-1)?.title ?? '')) {
        return new Promise((resolve) => {
          globalThis.testQuitAnswer = (response) => {
            delete globalThis.testQuitAnswer;
            resolve({ response });
          };
        });
      }
      return original.apply(dialog, args);
    };
    globalThis.testCloseWindow = () => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) throw new Error('No desktop window to close');
      win.close();
    };
    return true;
  });
  await call('providers.save', {
    kind: 'asr',
    provider: {
      id: 'fixture',
      name: 'Local test',
      type: 'openaiCompatible',
      apiKey: 'fixture',
      apiUrl: `http://127.0.0.1:${provider.address().port}/v1`,
      models: 'fixture',
    },
  });
  const job = await call('transcribe', {
    files: Array(fileCount).fill(wave),
    engine: 'cloud',
    model: 'fixture',
    providerId: 'fixture',
    sourceLanguage: 'en',
    config: { useEmbeddedSubtitles: false, maxConcurrentTasks: 3 },
  });
  await until(() => completedRequests > 0, 'mock transcription started');

  await app.evaluate(() => {
    globalThis.testCloseWindow();
    return true;
  });
  await until(
    () => app.evaluate(() => Boolean(globalThis.testQuitAnswer)),
    'quit confirmation',
  );
  const samples = [];
  const measure = async () => {
    for (let i = 0; i < 35; i++) {
      samples.push(await health());
      await delay(45);
    }
  };
  const list = async () => {
    for (let i = 0; i < 3; i++) {
      const result = await call('tasks.list', { limit: 40 });
      assert.ok(result.jobs.length >= historyJobs);
      assert.ok(result.desktop.length >= historyJobs);
    }
  };
  await Promise.all([measure(), list()]);
  const p95 = samples.sort((a, b) => a - b)[
    Math.ceil(samples.length * 0.95) - 1
  ];
  console.log(
    `/health during quit confirmation and backlog: p95 ${p95.toFixed(1)} ms`,
  );
  assert.ok(p95 < 200, `/health p95 ${p95.toFixed(1)} ms (expected <200 ms)`);
  await app.evaluate(() => {
    globalThis.testQuitAnswer(1);
    return true;
  });
  const getRun = () =>
    page.evaluate(
      (projectId) => window.ipc.invoke('taskRuns:get', { projectId }),
      job.id,
    );
  const committed = await until(async () => {
    const run = await getRun();
    return run?.files.find(
      (file) => file.stages.extractSubtitle?.status === 'succeeded',
    );
  }, 'transcription artifact committed');
  await app.evaluate(({ app }) => {
    setTimeout(() => app.quit(), 50);
    return true;
  });
  await until(
    () => app.evaluate(() => Boolean(globalThis.testQuitAnswer)),
    'second quit confirmation',
  );
  await Promise.all([
    app.waitForEvent('close', { timeout: 5500 }),
    app.evaluate(() => {
      setTimeout(() => globalThis.testQuitAnswer(0), 25);
      return true;
    }),
  ]);
  app = undefined;
  const restarted = await launch(true);
  assert.equal(
    (await restarted.call('tasks.get', { id: job.id })).status,
    'interrupted',
  );
  const items = JSON.parse(
    await fs.readFile(path.join(profile, 'work-items.json'), 'utf8'),
  );
  const task = items.find((entry) => entry.id === job.id);
  assert.equal(
    task.pipelineFiles.find((file) => file.uuid === committed.fileId).stageRuns
      .extractSubtitle.status,
    'succeeded',
  );
  console.log(
    JSON.stringify({
      files: fileCount,
      historyJobs,
      healthP95Ms: +p95.toFixed(1),
      healthMaxMs: +samples.at(-1).toFixed(1),
      healthSamples: samples.length,
      reviewReceiptUnchanged: true,
      shutdownRecovery: true,
    }),
  );
} finally {
  if (app) {
    const child = app.process();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;
    }
  }
  provider.closeAllConnections();
  await new Promise((resolve) => provider.close(resolve));
  await fs.rm(root, { recursive: true, force: true });
}
