import { monitorEventLoopDelay } from 'node:perf_hooks';
import { jsonStorageMetrics } from './jsonStorage';
import { appendLog } from './logStorage';
import { transcriptionQueueCounts } from './taskProcessor';
import { transcriptionEngineActivity } from './transcriptionRouter';

export function startTaskDiagnostics() {
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  const timer = setInterval(() => {
    const queue = transcriptionQueueCounts();
    const storage = jsonStorageMetrics();
    const eventLoop = {
      p95Ms: Math.round(loop.percentile(95) / 1_000_000),
      maxMs: Math.round(loop.max / 1_000_000),
    };
    loop.reset();
    if (
      !queue.active &&
      !queue.queued &&
      !storage.pending &&
      storage.maxRequestMs < 250 &&
      eventLoop.maxMs < 250
    )
      return;
    appendLog({
      message: `Task activity ${JSON.stringify({ queue, storage, eventLoop, engines: transcriptionEngineActivity() })}`,
      type: 'info',
      timestamp: Date.now(),
    });
  }, 30_000);
  timer.unref();
}
