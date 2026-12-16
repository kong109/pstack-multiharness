#!/usr/bin/env node
import { readFileSync, existsSync, mkdirSync, watch } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const args = process.argv.slice(2);
let inboxPath = '';
let sessionDir = '';
let afterSeq = 0;
let timeoutSeconds = 0;

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--inbox' && args[i + 1]) inboxPath = args[++i];
  else if (args[i] === '--dir' && args[i + 1]) sessionDir = args[++i];
  else if (args[i] === '--after' && args[i + 1]) afterSeq = Number(args[++i]) || 0;
  else if (args[i] === '--timeout' && args[i + 1]) timeoutSeconds = Number(args[++i]) || 0;
  else if (args[i] === '--help' || args[i] === '-h') {
    console.log(
      'Usage: wait-answer.mjs (--dir <session-dir> | --inbox <inbox.jsonl>) [--after <seq>] [--timeout <sec>]'
    );
    process.exit(0);
  }
}

if (!inboxPath && sessionDir) {
  inboxPath = join(resolve(sessionDir), 'inbox.jsonl');
}

if (!inboxPath) {
  console.error('Error: pass --dir <session-dir> or --inbox <path/to/inbox.jsonl>.');
  process.exit(2);
}

inboxPath = resolve(inboxPath);
const dir = dirname(inboxPath);
mkdirSync(dir, { recursive: true });

function readNewEntries() {
  if (!existsSync(inboxPath)) return [];
  const lines = readFileSync(inboxPath, 'utf8')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  const out = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (typeof obj.seq === 'number' && obj.seq > afterSeq) {
        out.push(obj);
      }
    } catch {}
  }
  return out;
}

let done = false;
let watcher = null;
let pollInterval = null;
let timeoutHandle = null;

function cleanup() {
  if (watcher) watcher.close();
  if (pollInterval) clearInterval(pollInterval);
  if (timeoutHandle) clearTimeout(timeoutHandle);
}

function finishIfReady() {
  if (done) return;
  const fresh = readNewEntries();
  if (fresh.length > 0) {
    done = true;
    cleanup();
    const lastSeq = fresh.reduce((max, item) => Math.max(max, item.seq), afterSeq);
    console.log(JSON.stringify({ lastSeq, received: fresh }, null, 2));
  }
}

watcher = watch(dir, () => {
  setTimeout(finishIfReady, 40);
});

pollInterval = setInterval(finishIfReady, 500);

if (timeoutSeconds > 0) {
  timeoutHandle = setTimeout(() => {
    if (done) return;
    done = true;
    cleanup();
    console.log(JSON.stringify({ timeout: true, after: afterSeq }, null, 2));
    process.exit(124);
  }, timeoutSeconds * 1000);
}

// Arm first so an immediate result can close every handle and flush large batches.
finishIfReady();

process.on('SIGINT', () => {
  cleanup();
  process.exit(130);
});
process.on('SIGTERM', () => {
  cleanup();
  process.exit(143);
});
