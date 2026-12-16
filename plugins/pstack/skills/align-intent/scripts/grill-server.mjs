#!/usr/bin/env node
import { createServer } from 'node:http';
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  watch,
  statSync
} from 'node:fs';
import { join, dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_HTML_PATH = resolve(SCRIPT_DIR, '..', 'assets', 'grill.html');

const args = process.argv.slice(2);
let sessionDir = process.env.GRILL_DIR || '';
let customHtmlPath = process.env.GRILL_HTML || '';
let fontsDir = process.env.GRILL_FONTS_DIR || '';
let requestedPort = Number(process.env.GRILL_PORT || 0);

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--dir' && args[i + 1]) sessionDir = args[++i];
  else if (args[i] === '--html' && args[i + 1]) customHtmlPath = args[++i];
  else if (args[i] === '--fonts-dir' && args[i + 1]) fontsDir = args[++i];
  else if (args[i] === '--port' && args[i + 1]) requestedPort = Number(args[++i]) || 0;
  else if (args[i] === '--help' || args[i] === '-h') {
    console.log(
      'Usage: grill-server.mjs --dir <session-dir> [--port <n>] [--html <path>] [--fonts-dir <path>]'
    );
    process.exit(0);
  }
}

if (!sessionDir) {
  console.error('Error: --dir <session-dir> (or GRILL_DIR) is required.');
  process.exit(2);
}

const DIR = resolve(sessionDir);
mkdirSync(DIR, { recursive: true });

const STATE_PATH = join(DIR, 'state.json');
const INBOX_PATH = join(DIR, 'inbox.jsonl');
const PORT_PATH = join(DIR, 'port.txt');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.svg': 'image/svg+xml',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8'
};

function resolveHtmlPath() {
  if (customHtmlPath && existsSync(customHtmlPath)) return resolve(customHtmlPath);
  const overridePath = join(DIR, 'grill.html');
  if (existsSync(overridePath)) return overridePath;
  return DEFAULT_HTML_PATH;
}

function readState() {
  return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
}

function writeStateAtomic(state) {
  const tmp = `${STATE_PATH}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  renameSync(tmp, STATE_PATH);
}

function inbox() {
  if (!existsSync(INBOX_PATH)) return [];
  const lines = readFileSync(INBOX_PATH, 'utf8')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  return lines.map(line => JSON.parse(line));
}

function nextSeq() {
  return (inbox().at(-1)?.seq ?? 0) + 1;
}

// Browser writes and agent edits run synchronously on the same server after
// reading the body. A slow agent never writes back a stale copy of the page.
function processEvent(edit) {
  const state = readState();
  const seq = (state.lastProcessedSeq ?? 0) + 1;
  if (edit.seq !== seq) throw new Error(`Expected seq ${seq}. Read /api/state and resume from lastProcessedSeq.`);
  const entry = inbox().find(item => item.seq === seq);
  if (!entry || entry.questionId !== edit.questionId) throw new Error('Check seq and questionId against the inbox.');
  const q = state.questions.find(item => item.id === entry.questionId);
  const latest = q.clarificationRequest?.seq ?? q.userAnswer?.seq;
  if (!Number.isInteger(latest) || latest < seq) throw new Error('Missing submission on this card.');
  const superseded = latest > seq;
  if (!superseded) {
    if (entry.kind === 'answer') {
      if (!edit.agentResolution?.trim()) throw new Error('Provide agentResolution for the answer.');
      q.status = 'settled';
      q.agentResolution = edit.agentResolution;
    } else {
      const revision = edit.revision;
      if (!revision?.revisionNote?.trim()) throw new Error('Provide revision with revisionNote.');
      for (const key of Object.keys(revision)) {
        if (['id', 'status', 'userAnswer', 'clarificationRequest', 'clarificationHistory', 'agentResolution'].includes(key)) {
          throw new Error(`Cannot revise ${key}.`);
        }
      }
      Object.assign(q, revision);
      q.status = 'open';
      delete q.clarificationRequest;
    }
    for (const child of edit.followUps ?? []) {
      if (!child.id || state.questions.some(item => item.id === child.id)) throw new Error('Follow-ups need unique IDs.');
      if (!Array.isArray(child.options) || !child.options.length) throw new Error('Follow-ups need options.');
      const round = (q.round || 1) + 1;
      state.questions.push({ ...child, parentQuestionId: q.id, round, status: 'open' });
      state.round = Math.max(state.round || 1, round);
    }
    if (edit.glossary) state.glossary = edit.glossary;
    if (edit.agentMessage) state.agentMessage = edit.agentMessage;
  }

  state.lastProcessedSeq = seq;
  state.agentStatus = state.lastSubmittedSeq > seq ? 'processing'
    : state.questions.every(item => item.status === 'settled') ? 'awaiting-confirmation' : 'waiting';
  state.version = (state.version || 0) + 1;
  state.updatedAt = new Date().toISOString();
  writeStateAtomic(state);
  broadcastStatePing();
  return { ok: true, lastProcessedSeq: seq, superseded, agentStatus: state.agentStatus };
}

function readJsonBody(req, limitBytes = 256 * 1024) {
  req.setEncoding('utf8');
  return new Promise((resolveBody, rejectBody) => {
    let raw = '';
    let aborted = false;
    req.on('data', chunk => {
      if (aborted) return;
      raw += chunk;
      if (raw.length > limitBytes) {
        aborted = true;
        rejectBody(new Error('Request body too large.'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        resolveBody(JSON.parse(raw || '{}'));
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on('error', rejectBody);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(obj));
}

const sseClients = new Set();

function broadcastStatePing() {
  if (!existsSync(STATE_PATH)) return;
  let payload;
  try {
    const st = readState();
    const qs = st.questions || [];
    payload = JSON.stringify({
      version: st.version || 0,
      round: st.round || 1,
      agentStatus: st.agentStatus || 'waiting',
      settledCount: qs.filter(q => q.status === 'settled').length,
      submittedCount: qs.filter(q => q.status === 'submitted').length,
      clarifyingCount: qs.filter(q => q.status === 'clarifying').length,
      totalCount: qs.length
    });
  } catch {
    return;
  }
  for (const res of sseClients) {
    try {
      res.write(`event: state\ndata: ${payload}\n\n`);
    } catch {
      sseClients.delete(res);
    }
  }
}

let watchTimer = null;
const dirWatcher = watch(DIR, (_eventType, filename) => {
  if (filename === 'state.json' || !filename) {
    clearTimeout(watchTimer);
    watchTimer = setTimeout(broadcastStatePing, 60);
  }
});

// Fallback check in case atomic rename coalesces fs.watch events on macOS.
let lastMtime = 0;
const pollTimer = setInterval(() => {
  try {
    if (!existsSync(STATE_PATH)) return;
    const mtime = statSync(STATE_PATH).mtimeMs;
    if (mtime !== lastMtime) {
      lastMtime = mtime;
      broadcastStatePing();
    }
  } catch {}
}, 700);

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    try {
      const html = readFileSync(resolveHtmlPath(), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(html);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String(err) });
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/state') {
    try {
      const raw = readFileSync(STATE_PATH, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(raw);
    } catch (err) {
      sendJson(res, 503, { ok: false, error: `state.json unavailable: ${err.message}` });
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive'
    });
    res.write(': connected\n\n');
    sseClients.add(res);
    broadcastStatePing();
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (req.method === 'GET' && url.pathname.startsWith('/fonts/') && fontsDir) {
    const file = url.pathname.slice('/fonts/'.length);
    if (!/^[A-Za-z0-9_.-]+\.(ttf|woff2|woff)$/.test(file)) {
      sendJson(res, 400, { ok: false, error: 'Invalid font name.' });
      return;
    }
    const fontPath = join(resolve(fontsDir), file);
    if (!existsSync(fontPath)) {
      sendJson(res, 404, { ok: false, error: 'Font not found.' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Cache-Control': 'public, max-age=3600'
    });
    res.end(readFileSync(fontPath));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/process') {
    // Only the local agent supplies card markup. No browser or CORS callers.
    if (req.headers.origin || req.headers['x-align-intent'] !== 'agent') {
      sendJson(res, 403, { ok: false, error: 'Use the local agent command.' });
      return;
    }
    try {
      const edit = await readJsonBody(req);
      sendJson(res, 200, processEvent(edit));
    } catch (err) {
      sendJson(res, 409, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/answer') {
    try {
      const body = await readJsonBody(req);
      const questionId = String(body.questionId || '').trim();
      const choiceId = String(body.choiceId || '').trim();
      const comment = typeof body.comment === 'string' ? body.comment.trim() : '';

      if (!questionId || !choiceId) {
        sendJson(res, 400, { ok: false, error: 'questionId and choiceId are required.' });
        return;
      }

      const state = readState();
      const q = (state.questions || []).find(item => item.id === questionId);
      if (!q) {
        sendJson(res, 404, { ok: false, error: `Unknown question: ${questionId}` });
        return;
      }
      const opt = (q.options || []).find(o => o.id === choiceId);
      if (!opt) {
        sendJson(res, 400, { ok: false, error: `Unknown option ${choiceId} for ${questionId}` });
        return;
      }

      const seq = nextSeq();
      const ts = new Date().toISOString();
      const entry = {
        seq,
        ts,
        kind: 'answer',
        questionId,
        questionTitle: q.title,
        choiceId,
        choiceLabel: opt.label,
        acceptedRecommendation: Boolean(opt.recommended),
        comment
      };

      delete q.agentResolution;
      q.status = 'submitted';
      q.userAnswer = {
        seq,
        ts,
        choiceId,
        choiceLabel: opt.label,
        acceptedRecommendation: Boolean(opt.recommended),
        comment
      };
      delete q.clarificationRequest;
      state.version = (state.version || 0) + 1;
      state.agentStatus = 'processing';
      state.lastSubmittedSeq = seq;
      state.updatedAt = ts;

      writeStateAtomic(state);
      appendFileSync(INBOX_PATH, JSON.stringify(entry) + '\n', 'utf8');
      broadcastStatePing();

      sendJson(res, 200, { ok: true, seq, version: state.version, entry });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String(err.message || err) });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/clarify') {
    try {
      const body = await readJsonBody(req);
      const questionId = String(body.questionId || '').trim();
      const comment = typeof body.comment === 'string' ? body.comment.trim() : '';
      const previewedChoiceId = typeof body.previewedChoiceId === 'string'
        ? body.previewedChoiceId.trim()
        : '';

      if (!questionId) {
        sendJson(res, 400, { ok: false, error: 'questionId is required.' });
        return;
      }
      if (!comment) {
        sendJson(res, 400, {
          ok: false,
          error: 'Write a comment explaining what needs clarification before pressing Clarify.'
        });
        return;
      }

      const state = readState();
      const q = (state.questions || []).find(item => item.id === questionId);
      if (!q) {
        sendJson(res, 404, { ok: false, error: `Unknown question: ${questionId}` });
        return;
      }

      const seq = nextSeq();
      const ts = new Date().toISOString();
      const entry = {
        seq,
        ts,
        kind: 'clarify',
        questionId,
        questionTitle: q.title,
        comment,
        previewedChoiceId: previewedChoiceId || null
      };

      delete q.userAnswer;
      delete q.agentResolution;
      q.status = 'clarifying';
      q.clarificationRequest = {
        seq,
        ts,
        comment,
        previewedChoiceId: previewedChoiceId || null
      };
      if (!Array.isArray(q.clarificationHistory)) q.clarificationHistory = [];
      q.clarificationHistory.push({ seq, ts, comment });

      state.version = (state.version || 0) + 1;
      state.agentStatus = 'processing';
      state.lastSubmittedSeq = seq;
      state.updatedAt = ts;

      writeStateAtomic(state);
      appendFileSync(INBOX_PATH, JSON.stringify(entry) + '\n', 'utf8');
      broadcastStatePing();

      sendJson(res, 200, { ok: true, seq, version: state.version, entry });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String(err.message || err) });
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Not found' });
});

server.listen(requestedPort, '127.0.0.1', () => {
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : requestedPort;
  writeFileSync(PORT_PATH, String(port) + '\n', 'utf8');
  console.log(`GRILL_SERVER_READY http://127.0.0.1:${port}/`);
});

function shutdown(code) {
  dirWatcher.close();
  clearInterval(pollTimer);
  for (const client of sseClients) {
    try {
      client.end();
    } catch {}
  }
  server.close(() => process.exit(code));
  setTimeout(() => process.exit(code), 500).unref();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
