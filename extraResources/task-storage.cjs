const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { parentPort } = require('node:worker_threads');

function prepare(target, value) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(value));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return temporary;
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

function execute({ operation, target, value, mustExist }) {
  if (operation === 'read') {
    try {
      return JSON.parse(fs.readFileSync(target, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  if (operation === 'remove') {
    fs.rmSync(target, { force: true });
    return;
  }
  if (operation === 'prepare') return prepare(target, value);
  if (mustExist && !fs.existsSync(target)) {
    const error = new Error(`TASK_STORAGE_UNAVAILABLE: ${target}`);
    error.code = 'TASK_STORAGE_UNAVAILABLE';
    throw error;
  }
  const temporary = prepare(target, value);
  try {
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

const port = process.parentPort ?? parentPort;
port.on('message', (message) => {
  const request = process.parentPort ? message.data : message;
  try {
    port.postMessage({ id: request.id, value: execute(request) });
  } catch (error) {
    port.postMessage({
      id: request.id,
      error: { message: error.message, code: error.code },
    });
  }
});
