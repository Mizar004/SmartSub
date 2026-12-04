import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { setImmediate } from 'node:timers/promises';
import { redactField } from '../../automation/redact';

function* json(value: any): Generator<string> {
  if (Array.isArray(value)) {
    yield '[';
    for (let index = 0; index < value.length; index++) {
      if (index) yield ',';
      yield* json(value[index]);
    }
    yield ']';
  } else if (value !== null && typeof value === 'object') {
    yield '{';
    let first = true;
    for (const [key, raw] of Object.entries(value)) {
      if (raw === undefined) continue;
      const entry = redactField(key, raw, (value) => value);
      if (!first) yield ',';
      first = false;
      yield JSON.stringify(key) + ':';
      yield* json(entry);
    }
    yield '}';
  } else {
    yield JSON.stringify(value) ?? 'null';
  }
}

/** Keep the existing JSON envelope and yield between chunks, even on a fast socket. */
export async function writeTaskResponse(
  response: ServerResponse,
  value: unknown,
  signal: AbortSignal,
) {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  let buffer = '';
  for (const token of json(value)) {
    buffer += token;
    if (buffer.length < 32 * 1024) continue;
    signal.throwIfAborted();
    if (!response.write(buffer)) await once(response, 'drain', { signal });
    await setImmediate(undefined, { signal });
    buffer = '';
  }
  if (!signal.aborted) response.end(buffer);
}
