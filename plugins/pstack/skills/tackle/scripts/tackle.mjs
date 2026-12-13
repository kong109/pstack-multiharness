#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import { projectId, worktreeName } from '../../poteto-mode/scripts/worktree-name.mjs';

const MAX_STRIKES = 3;
const VERDICTS = ['PASS', 'PASS+NOTES', 'FAIL'];
const CATEGORIES = { 'act-on': 'Act on', consider: 'Consider', noted: 'Noted' };
const CATEGORY_CLASS = { 'act-on': 'bad', consider: 'warn', noted: 'plain' };
const KINDS = {
  decision: 'Decisions for you',
  risk: 'Risks',
  'follow-up': 'Follow-ups',
  flake: 'Flakes',
  deferred: 'Deferred findings',
};

class Invalid extends Error {}

const fail = (file, msg) => {
  throw new Invalid(`${file}: ${msg}`);
};

function readJson(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    fail(file, 'missing');
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e) {
    fail(file, `not valid JSON (${e.message})`);
  }
}

function need(obj, where, fields) {
  if (!obj || typeof obj !== 'object') fail(where, 'must be an object');
  for (const [key, type] of Object.entries(fields)) {
    const v = obj[key];
    const ok =
      type === 'array' ? Array.isArray(v) : type === 'string' ? typeof v === 'string' && v.trim() !== '' : typeof v === type;
    if (!ok) fail(where, `"${key}" must be ${type === 'string' ? 'a non-empty string' : `a ${type}`}`);
  }
}

function checkNoteworthy(list, where) {
  if (!Array.isArray(list)) fail(where, '"noteworthy" must be an array');
  list.forEach((n, i) => {
    need(n, `${where} noteworthy[${i}]`, { kind: 'string', text: 'string' });
    if (!KINDS[n.kind]) fail(`${where} noteworthy[${i}]`, `"kind" must be one of ${Object.keys(KINDS).join(', ')}`);
  });
}

const sameSha = (a, b) => a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));

function checkHandin(h, file, k) {
  need(h, file, { round: 'number' });
  if (h.round !== k) fail(file, `"round" is ${h.round}, expected ${k}`);
  if (h.blocked) {
    need(h.blocked, `${file} blocked`, { reason: 'string' });
    return h;
  }
  need(h, file, {
    pr: 'number', url: 'string', branch: 'string', head: 'string', problem: 'string', rootCause: 'string',
    solution: 'string', files: 'array', tests: 'array', gate: 'string', mutants: 'array',
  });
  checkNoteworthy(h.noteworthy ?? [], file);
  return h;
}

function checkReview(r, file, k, handin) {
  need(r, file, { round: 'number', head: 'string', baseSha: 'string', patchId: 'string', verdict: 'string', summary: 'string', findings: 'array' });
  if (r.round !== k) fail(file, `"round" is ${r.round}, expected ${k}`);
  if (handin.blocked) fail(file, `handin-${k}.json is blocked, so there is nothing to verify`);
  if (!VERDICTS.includes(r.verdict)) fail(file, `"verdict" must be one of ${VERDICTS.join(', ')}`);
  if (!sameSha(r.head, handin.head)) fail(file, `verified head ${r.head} is not the handed-in head ${handin.head}`);
  r.findings.forEach((f, i) => {
    need(f, `${file} findings[${i}]`, { category: 'string', summary: 'string' });
    if (!CATEGORIES[f.category]) fail(`${file} findings[${i}]`, `"category" must be one of ${Object.keys(CATEGORIES).join(', ')}`);
  });
  const lanes = r.lanes ?? [];
  if (!Array.isArray(lanes)) fail(file, '"lanes" must be an array');
  lanes.forEach((l, i) => {
    need(l, `${file} lanes[${i}]`, { name: 'string', result: 'string' });
    if (!['pass', 'fail'].includes(l.result)) fail(`${file} lanes[${i}]`, '"result" must be pass or fail');
  });
  const actOn = r.findings.some((f) => f.category === 'act-on') || lanes.some((l) => l.result === 'fail');
  if (r.verdict === 'FAIL' && !actOn) fail(file, 'is FAIL with no act-on finding or failed lane; record what must change');
  if (r.verdict !== 'FAIL' && actOn) fail(file, `is ${r.verdict} despite an act-on finding or failed lane; that verdict is FAIL`);
  if (r.verdict === 'PASS' && r.findings.length) fail(file, 'is PASS with findings; that verdict is PASS+NOTES');
  if (r.verdict === 'PASS+NOTES' && !r.findings.length) fail(file, 'is PASS+NOTES with no findings; that verdict is PASS');
  return r;
}

function loadRounds(dir, n) {
  const idir = join(dir, String(n));
  const names = existsSync(idir) ? readdirSync(idir) : [];
  const numbered = (kind) =>
    names
      .map((f) => f.match(new RegExp(`^${kind}-(\\d+)\\.json$`)))
      .filter(Boolean)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
  const handins = numbered('handin');
  const reviews = numbered('review');
  handins.forEach((k, i) => {
    if (k !== i + 1) fail(join(idir, `handin-${i + 1}.json`), 'missing; hand-ins are numbered 1, 2, 3 with no gaps');
  });
  for (const k of reviews) if (!handins.includes(k)) fail(join(idir, `review-${k}.json`), `has no handin-${k}.json`);
  const rounds = handins.map((k) => {
    const handin = checkHandin(readJson(join(idir, `handin-${k}.json`)), join(idir, `handin-${k}.json`), k);
    const rfile = join(idir, `review-${k}.json`);
    const review = reviews.includes(k) ? checkReview(readJson(rfile), rfile, k, handin) : null;
    const result = handin.blocked ? 'blocked' : !review ? 'awaiting-verdict' : review.verdict === 'FAIL' ? 'failed' : 'passed';
    return { round: k, handin, review, result };
  });
  rounds.slice(0, -1).forEach((r) => {
    if (r.result === 'passed' || r.result === 'awaiting-verdict')
      fail(join(idir, `handin-${r.round + 1}.json`), `exists although round ${r.round} is ${r.result}`);
  });
  return rounds;
}

function assess(meta, rounds) {
  const reset = Math.max(0, ...(meta.resets ?? []));
  const live = rounds.filter((r) => r.round > reset);
  const last = live.at(-1);
  const strikes = live.filter((r) => r.result === 'failed' || r.result === 'blocked').length;
  const base = { strikes };
  if (meta.merged) return { ...base, state: 'merged' };
  if (!rounds.length) return { ...base, state: 'open', next: 'fix', round: 1 };
  if (!last) return { ...base, state: 'fixing-forward', next: 'rework', round: rounds.length + 1, lastRound: rounds.length };
  const { pr, url, head } = last.handin;
  if (last.result === 'awaiting-verdict') return { ...base, state: 'verifying', next: 'verify', round: last.round, pr, url, head };
  if (last.result === 'passed') return { ...base, state: 'verified', next: 'merge', round: last.round, pr, url, head };
  if (last.result === 'blocked' && last.handin.blocked.needsHuman)
    return { ...base, state: 'stopped', next: 'abort', reason: `the owner needs a human: ${last.handin.blocked.reason}` };
  if (strikes >= MAX_STRIKES)
    return { ...base, state: 'stopped', next: 'abort', reason: `${strikes} rounds in a row ended without a passing verdict` };
  return { ...base, state: 'fixing-forward', next: 'rework', round: last.round + 1, lastRound: last.round };
}

function load(dir) {
  const file = join(dir, 'run.json');
  const run = readJson(file);
  need(run, file, { repo: 'string', runId: 'string', base: 'string', branch: 'string', worktreeDir: 'string', issues: 'array' });
  if (!isAbsolute(run.worktreeDir)) fail(file, '"worktreeDir" must be an absolute path');
  if (run.projectId !== undefined && (typeof run.projectId !== 'string' || !/^[a-z0-9]{2}$/.test(run.projectId)))
    fail(file, '"projectId" must be two lowercase letters or digits');
  if (!run.issues.length) fail(file, '"issues" is empty');
  run.issues.forEach((it, i) => {
    const where = `${file} issues[${i}]`;
    need(it, where, { number: 'number', title: 'string', url: 'string' });
    if (it.merged) need(it.merged, `${where} merged`, { pr: 'number', url: 'string', commit: 'string' });
    if (it.resets && !(Array.isArray(it.resets) && it.resets.every(Number.isInteger))) fail(where, '"resets" must be an array of round numbers');
  });
  if (run.abort) need(run.abort, `${file} abort`, { issue: 'number', reason: 'string' });
  if (run.final) need(run.final, `${file} final`, { pr: 'number', url: 'string', commit: 'string' });
  if (run.landing) {
    need(run.landing, `${file} landing`, { pr: 'number', url: 'string', head: 'string', approvedAt: 'string' });
    if (Number.isNaN(Date.parse(run.landing.approvedAt))) fail(file, '"landing.approvedAt" must be an ISO date');
    if (run.landing.blocked) need(run.landing.blocked, `${file} landing.blocked`, { reason: 'string' });
    if (run.abort) fail(file, '"landing" and "abort" are both set');
  }
  checkNoteworthy(run.noteworthy ?? [], file);
  const issues = run.issues.map((meta) => {
    const rounds = loadRounds(dir, meta.number);
    return { meta, rounds, ...assess(meta, rounds) };
  });
  const firstOpen = issues.findIndex((i) => i.state !== 'merged');
  if (firstOpen >= 0)
    for (const later of issues.slice(firstOpen + 1))
      if (later.rounds.length || later.meta.merged)
        fail(file, `#${later.meta.number} has started although #${issues[firstOpen].meta.number} before it has not merged`);
  for (const key of ['landing', 'final'])
    if (run[key] && firstOpen >= 0) fail(file, `"${key}" is set although #${issues[firstOpen].meta.number} has not merged`);
  return { run, issues };
}

// Keep existing paths on resume. Shared verification checkouts belong to the run's first issue.
function worktree(run, role, issue = run.issues[0].number) {
  const old = join(run.worktreeDir, role === 'owner' ? String(issue) : role);
  if (existsSync(old)) return old;
  const ref = role === 'land' ? { pr: run.landing.pr } : { issue };
  return join(run.worktreeDir, worktreeName(run.projectId ?? projectId(run.repo), role, ref));
}

function status({ run, issues }) {
  const summary = issues.map((i) => ({ issue: i.meta.number, state: i.state, rounds: i.rounds.length, strikes: i.strikes }));
  if (run.final) return { outcome: 'merged', next: 'done', issues: summary };
  if (run.abort) return { outcome: 'aborted', next: 'stopped', issue: run.abort.issue, reason: run.abort.reason, issues: summary };
  const wt = (name) => worktree(run, name);
  const cur = issues.find((i) => i.state !== 'merged');
  if (!cur && !run.landing) return { outcome: 'running', next: 'land', issues: summary };
  if (!cur) {
    const { pr, url, head, approvedAt, blocked } = run.landing;
    const landing = { outcome: 'approved', pr, url, head, approvedAt };
    if (blocked) return { ...landing, next: 'await-human', reason: blocked.reason, issues: summary };
    return { ...landing, next: 'await-lander', issues: summary };
  }
  const { meta, rounds, state, ...step } = cur;
  const lanes = step.next === 'verify' ? { lanes: { gates: wt('gates'), live: wt('live'), regression: wt('regression') } } : {};
  return { outcome: 'running', issue: meta.number, ...step, worktree: worktree(run, 'owner', meta.number), ...lanes, issues: summary };
}

function queue(repoDir) {
  if (!existsSync(repoDir)) fail(repoDir, 'missing; expected ~/.agents/tackle/<owner>-<repo>');
  const approved = [];
  const invalid = [];
  for (const entry of readdirSync(repoDir, { withFileTypes: true })) {
    const dir = join(repoDir, entry.name);
    if (!entry.isDirectory() || !existsSync(join(dir, 'run.json'))) continue;
    try {
      const { run } = load(dir);
      if (run.landing && !run.final) approved.push({ dir, run });
    } catch (e) {
      if (!(e instanceof Invalid)) throw e;
      let raw = null;
      try {
        raw = readJson(join(dir, 'run.json'));
      } catch {}
      if (!raw || (raw.landing && !raw.final)) invalid.push({ runDir: dir, error: e.message });
    }
  }
  approved.sort(
    (x, y) => Date.parse(x.run.landing.approvedAt) - Date.parse(y.run.landing.approvedAt) || x.run.runId.localeCompare(y.run.runId),
  );
  const entries = approved.map(({ dir, run }) => ({
    runDir: dir,
    runId: run.runId,
    repo: run.repo,
    base: run.base,
    branch: run.branch,
    pr: run.landing.pr,
    url: run.landing.url,
    head: run.landing.head,
    approvedAt: run.landing.approvedAt,
    worktree: worktree(run, 'land'),
    ...(run.landing.blocked && { blocked: run.landing.blocked.reason }),
  }));
  const [first] = entries;
  if (invalid.length) return { next: 'fix-invalid', invalid, queue: entries };
  if (!first) return { next: 'idle', queue: entries };
  if (first.blocked) return { next: 'stopped', reason: first.blocked, ...first, queue: entries };
  return { next: 'land', ...first, queue: entries };
}

const lockFile = (repoDir) => join(repoDir, 'lander.lock');

function claim(repoDir, id) {
  const file = lockFile(repoDir);
  try {
    writeFileSync(file, JSON.stringify({ by: id, since: new Date().toISOString() }), { flag: 'wx' });
    return { claimed: true, by: id };
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const held = readJson(file);
  if (held.by === id) return { claimed: true, by: id, since: held.since };
  fail(file, `held by ${held.by} since ${held.since}. Another lander is running, or delete this file if it crashed`);
}

function release(repoDir, id) {
  const file = lockFile(repoDir);
  if (!existsSync(file)) return { released: false };
  const held = readJson(file);
  if (held.by !== id) fail(file, `held by ${held.by}, not ${id}`);
  rmSync(file);
  return { released: true };
}

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const short = (sha) => sha.slice(0, 7);
const a = (href, label) => `<a href="${esc(href)}" target="_blank" rel="noopener">${label}</a>`;

function inline(text, repo) {
  return String(text)
    .split(/`([^`]+)`/)
    .map((part, i) => {
      if (i % 2) return `<code>${esc(part)}</code>`;
      return esc(part).replace(/(https?:\/\/[^\s<>"]+)|(^|[^\w&/])#(\d+)\b/g, (m, url, pre, num) => {
        if (url) {
          const trail = url.match(/[.,;:)]+$/)?.[0] ?? '';
          const clean = trail ? url.slice(0, -trail.length) : url;
          return a(clean.replace(/&amp;/g, '&'), clean) + trail;
        }
        return `${pre}${a(`https://github.com/${repo}/issues/${num}`, `#${num}`)}`;
      });
    })
    .join('');
}

const prose = (text, repo) =>
  String(text)
    .split(/\n\s*\n/)
    .map((p) => `<p>${inline(p.trim(), repo).replace(/\n/g, '<br>')}</p>`)
    .join('');

const list = (items, repo, cls = 'plain') =>
  items.length ? `<ul class="${cls}">${items.map((t) => `<li>${inline(t, repo)}</li>`).join('')}</ul>` : '<p class="muted">None recorded.</p>';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const STATE_CHIP = {
  merged: ['ok', 'Merged'],
  verified: ['ok', 'Verified'],
  verifying: ['accent', 'Verifying'],
  'fixing-forward': ['warn', 'Fixing forward'],
  stopped: ['bad', 'Stopped'],
};

function stateChip(issue, run) {
  if (issue.state === 'open') {
    if (run.abort) return chip('plain', 'Not started');
    return chip('accent', issue.rounds.length ? 'Rework' : 'Fixing');
  }
  if (issue.state === 'merged' && run.final) return chip('ok', `On ${esc(run.base)}`);
  if (run.abort?.issue === issue.meta.number) return chip('bad', 'Stopped');
  const [cls, label] = STATE_CHIP[issue.state];
  return chip(cls, label);
}

const chip = (cls, label) => `<span class="chip ${cls}">${label}</span>`;

const finding = (f, repo) =>
  `<li>${chip(CATEGORY_CLASS[f.category], CATEGORIES[f.category])} <span>${inline(f.summary, repo)}${f.where ? ` <code>${esc(f.where)}</code>` : ''}</span></li>`;

function pips(issue, run) {
  const marks = { passed: ['pass', '✓'], failed: ['fail', '✕'], blocked: ['block', '!'], 'awaiting-verdict': ['wait', '·'] };
  const used = issue.rounds.map((r) => {
    const [cls, glyph] = marks[r.result];
    return `<span class="pip ${cls}" title="Round ${r.round}: ${r.result.replace('-', ' ')}">${glyph}</span>`;
  });
  const settled = issue.state === 'merged' || issue.state === 'verified' || issue.state === 'stopped' || run.abort;
  const live = issue.rounds.filter((r) => r.round > Math.max(0, ...(issue.meta.resets ?? []))).length;
  const spare = settled ? 0 : Math.max(0, MAX_STRIKES - live);
  const empty = Array.from({ length: spare }, () => '<span class="pip" title="Round not used"></span>');
  return `<span class="pips" aria-label="${plural(issue.rounds.length, 'round')}">${[...used, ...empty].join('')}</span>`;
}

const latestWork = (issue) => [...issue.rounds].reverse().find((r) => !r.handin.blocked)?.handin;

function collectNoteworthy(run, issues) {
  const items = (run.noteworthy ?? []).map((n) => ({ ...n }));
  for (const issue of issues) {
    const work = latestWork(issue);
    for (const n of work?.noteworthy ?? []) items.push({ ...n, issue: issue.meta.number });
    const passing = issue.rounds.find((r) => r.result === 'passed')?.review;
    for (const f of (passing?.findings ?? []).filter((f) => f.category === 'consider'))
      items.push({ kind: 'deferred', text: `${f.summary}${f.where ? ` (\`${f.where}\`)` : ''}`, link: passing.reviewUrl, issue: issue.meta.number });
  }
  return items;
}

function coverSlide(run, issues) {
  const merged = issues.filter((i) => i.state === 'merged').length;
  const n = issues.length;
  let headline;
  let sub;
  if (run.final) {
    headline = `${plural(n, 'issue')} resolved and merged to ${esc(run.base)}`;
    sub = 'Every issue passed pstack verification, was approved by the reviewer account, and landed through one PR.';
  } else if (run.landing) {
    headline = `${plural(n, 'issue')} verified and approved to land on ${esc(run.base)}`;
    sub = run.landing.blocked
      ? `The lander stopped on landing PR #${run.landing.pr}. ${inline(run.landing.blocked.reason, run.repo)}`
      : `Landing PR #${run.landing.pr} is approved and waits its turn in the lander's queue.`;
  } else if (run.abort) {
    headline = `Stopped at #${run.abort.issue}`;
    sub = `${inline(run.abort.reason, run.repo)}. ${merged} of ${n} issues reached the run branch. Nothing reached ${esc(run.base)}.`;
  } else {
    headline = `${merged} of ${n} issues merged so far`;
    sub = 'The run is still in progress.';
  }
  const meta = [
    ['Repository', a(`https://github.com/${run.repo}`, esc(run.repo))],
    ['Run branch', `<code>${esc(run.branch)}</code>`],
    (run.final ?? run.landing) && ['Landing PR', a((run.final ?? run.landing).url, `#${(run.final ?? run.landing).pr}`)],
    run.final && [`${esc(run.base)} commit`, a(`https://github.com/${run.repo}/commit/${run.final.commit}`, `<code>${short(run.final.commit)}</code>`)],
    run.startedAt && ['Started', esc(run.startedAt)],
    run.final?.finishedAt && ['Finished', esc(run.final.finishedAt)],
  ].filter(Boolean);
  return `
    <p class="eyebrow">Tackle run <span class="sep">/</span> ${esc(run.runId)}</p>
    <h1>${headline}</h1>
    <p class="lede">${sub}</p>
    <ol class="sequence">${issues
      .map((i) => `<li><span class="num">#${i.meta.number}</span> <span class="seq-title">${esc(i.meta.title)}</span> ${stateChip(i, run)}</li>`)
      .join('')}</ol>
    <dl class="meta">${meta.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>`;
}

function overviewSlide(run, issues) {
  const rows = issues
    .map((i, idx) => {
      const work = latestWork(i);
      const pr = i.meta.merged ?? (work && { pr: work.pr, url: work.url });
      return `<tr>
        <td class="num">${idx + 1}</td>
        <td>${a(i.meta.url, `#${i.meta.number}`)} ${esc(i.meta.title)}</td>
        <td>${stateChip(i, run)}</td>
        <td>${pips(i, run)}</td>
        <td>${pr ? a(pr.url, `#${pr.pr}`) : '<span class="muted">none</span>'}</td>
        <td>${i.meta.merged ? a(`https://github.com/${run.repo}/commit/${i.meta.merged.commit}`, `<code>${short(i.meta.merged.commit)}</code>`) : '<span class="muted">none</span>'}</td>
      </tr>`;
    })
    .join('');
  return `
    <p class="eyebrow">The sequence</p>
    <h2>Issues in the order they were resolved</h2>
    <div class="table-wrap"><table>
      <thead><tr><th>Order</th><th>Issue</th><th>Status</th><th>Verdicts</th><th>PR</th><th>Commit on run branch</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <p class="legend"><span class="pip pass">✓</span> pass <span class="pip fail">✕</span> fail <span class="pip block">!</span> owner blocked <span class="pip wait">·</span> awaiting verdict <span class="pip"></span> round left. ${MAX_STRIKES} rounds without a passing verdict stop the run.</p>`;
}

function roundsBlock(issue, repo) {
  if (!issue.rounds.length) return '<p class="muted">No rounds yet.</p>';
  return issue.rounds
    .map((r) => {
      if (r.handin.blocked)
        return `<div class="round"><span class="rlabel">R${r.round}</span><div>${chip('warn', 'Owner blocked')}${prose(r.handin.blocked.reason, repo)}</div></div>`;
      if (!r.review)
        return `<div class="round"><span class="rlabel">R${r.round}</span><div>${chip('accent', 'Awaiting verdict')} <code>${short(r.handin.head)}</code></div></div>`;
      const v = chip(r.review.verdict === 'FAIL' ? 'bad' : 'ok', esc(r.review.verdict));
      const lanes = (r.review.lanes ?? [])
        .map((l) => `<span class="chip ${l.result === 'pass' ? 'ok' : 'bad'}" title="${esc(l.note ?? '')}">${esc(l.name)}</span>`)
        .join(' ');
      const findings = r.review.findings.map((f) => finding(f, repo)).join('');
      return `<div class="round"><span class="rlabel">R${r.round}</span><div>
        <p class="rhead">${v} <code>${short(r.review.head)}</code>${r.review.reviewUrl ? ` ${a(r.review.reviewUrl, 'PR review')}` : ''}</p>
        ${lanes ? `<p class="chips">${lanes}</p>` : ''}
        ${prose(r.review.summary, repo)}
        ${findings ? `<ul class="findings">${findings}</ul>` : ''}
      </div></div>`;
    })
    .join('');
}

function issueSlide(issue, idx, total, run) {
  const repo = run.repo;
  const work = latestWork(issue);
  const pr = issue.meta.merged ?? (work && { pr: work.pr, url: work.url });
  const head = `
    <p class="eyebrow">Issue ${idx + 1} of ${total} <span class="sep">/</span> ${a(issue.meta.url, `#${issue.meta.number}`)}</p>
    <h2>${esc(issue.meta.title)}</h2>
    <p class="chips">${stateChip(issue, run)} ${pr ? chip('plain', `PR ${a(pr.url, `#${pr.pr}`)}`) : ''} ${
      issue.meta.merged ? chip('plain', `commit ${a(`https://github.com/${repo}/commit/${issue.meta.merged.commit}`, short(issue.meta.merged.commit))}`) : ''
    } ${pips(issue, run)}</p>`;
  if (!work) return `${head}<h3>Verdicts</h3>${roundsBlock(issue, repo)}`;
  const notes = (work.noteworthy ?? [])
    .map((n) => `<li>${chip('plain', KINDS[n.kind])} <span>${inline(n.text, repo)}${n.link ? ` ${a(n.link, 'link')}` : ''}</span></li>`)
    .join('');
  return `${head}
    <div class="cols-3">
      <div><h3>Problem</h3>${prose(work.problem, repo)}</div>
      <div><h3>Root cause</h3>${prose(work.rootCause, repo)}</div>
      <div><h3>Solution</h3>${prose(work.solution, repo)}</div>
    </div>
    <div class="cols-2">
      <div class="stack">
        <div><h3>Gate</h3><p><code>${short(work.head)}</code> ${inline(work.gate, repo)}</p></div>
        <div><h3>Tests added</h3>${list(work.tests, repo)}</div>
        <div><h3>Mutants tried</h3>${list(work.mutants, repo)}</div>
        <div><h3>Files changed</h3><p class="files">${work.files.map((f) => `<code>${esc(f)}</code>`).join(' ') || '<span class="muted">None recorded.</span>'}</p></div>
      </div>
      <div><h3>Verdicts</h3>${roundsBlock(issue, repo)}</div>
    </div>
    ${notes ? `<div><h3>Noted by the owner</h3><ul class="notes">${notes}</ul></div>` : ''}`;
}

function abortSlide(run, issues) {
  const stopped = issues.find((i) => i.meta.number === run.abort.issue);
  const lastReview = [...(stopped?.rounds ?? [])].reverse().find((r) => r.review)?.review;
  const open = (lastReview?.findings ?? []).filter((f) => f.category === 'act-on');
  const merged = issues.filter((i) => i.state === 'merged');
  const unstarted = issues.filter((i) => i.state === 'open' && !i.rounds.length && i.meta.number !== run.abort.issue);
  const work = stopped && latestWork(stopped);
  return `
    <p class="eyebrow">Needs you</p>
    <h2>Why the run stopped at #${run.abort.issue}</h2>
    <p class="lede">${inline(run.abort.reason, run.repo)}.</p>
    <div class="cols-2">
      <div><h3>Unresolved findings</h3>${
        open.length
          ? `<ul class="findings">${open.map((f) => finding(f, run.repo)).join('')}</ul>`
          : '<p class="muted">None. The owner stopped before a verdict.</p>'
      }</div>
      <div><h3>Where things stand</h3><ul class="plain">
        <li>Run branch <code>${esc(run.branch)}</code> holds ${merged.length ? merged.map((i) => `#${i.meta.number}`).join(', ') : 'no merged issues'}. It is not merged to ${esc(run.base)}.</li>
        ${work ? `<li>PR ${a(work.url, `#${work.pr}`)} for #${run.abort.issue} is open with its verdicts. Its worktree is still on disk at <code>${esc(worktree(run, 'owner', run.abort.issue))}</code>.</li>` : ''}
        <li>${unstarted.length ? `Not started: ${unstarted.map((i) => `#${i.meta.number}`).join(', ')}.` : 'No later issues were waiting.'}</li>
      </ul></div>
    </div>
    <div><h3>Your options</h3><ul class="plain">
      <li>Settle the open question or push a fix, then run <code>/tackle</code> again with the same issues. The run resumes with three fresh rounds for #${run.abort.issue}.</li>
      <li>Drop #${run.abort.issue} and run <code>/tackle</code> on the rest.</li>
      <li>Merge the run branch as it stands to land the issues already verified.</li>
    </ul></div>`;
}

function chainSlide(run, issues) {
  const items = collectNoteworthy(run, issues);
  const groups = Object.entries(KINDS)
    .map(([kind, label]) => {
      const mine = items.filter((n) => n.kind === kind);
      if (!mine.length) return '';
      return `<div class="group"><h3>${label}</h3><ul class="notes">${mine
        .map((n) => `<li>${n.issue ? chip('plain', `#${n.issue}`) : ''} <span>${inline(n.text, run.repo)}${n.link ? ` ${a(n.link, 'link')}` : ''}</span></li>`)
        .join('')}</ul></div>`;
    })
    .join('');
  return `
    <p class="eyebrow">Up the chain</p>
    <h2>What to pass on</h2>
    ${groups ? `<div class="groups">${groups}</div>` : '<p class="lede">Nothing to escalate. Every finding was fixed and no decision is waiting.</p>'}`;
}

const CSS = `
:root {
  --paper: #eef1f5;
  --sheet: #ffffff;
  --ink: #151a23;
  --muted: #576072;
  --rule: #d8dde6;
  --accent: #2846c4;
  --accent-soft: #e3e8fa;
  --ok: #19703f;
  --ok-soft: #ddf0e4;
  --bad: #b0281f;
  --bad-soft: #f7e0dd;
  --warn: #855600;
  --warn-soft: #f4ead2;
  --display: "Archivo", "Arial Narrow", Arial, sans-serif;
  --body: "IBM Plex Sans", "Segoe UI", system-ui, sans-serif;
  --mono: "IBM Plex Mono", ui-monospace, "Cascadia Mono", Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --paper: #0e1219; --sheet: #161b24; --ink: #e5e8ee; --muted: #99a2b4; --rule: #2a3141;
    --accent: #95a8ff; --accent-soft: #1e2650; --ok: #6cd39a; --ok-soft: #13301f;
    --bad: #ff9088; --bad-soft: #3b1816; --warn: #e6b85c; --warn-soft: #33280f;
    color-scheme: dark;
  }
}
:root[data-theme="dark"] {
  --paper: #0e1219; --sheet: #161b24; --ink: #e5e8ee; --muted: #99a2b4; --rule: #2a3141;
  --accent: #95a8ff; --accent-soft: #1e2650; --ok: #6cd39a; --ok-soft: #13301f;
  --bad: #ff9088; --bad-soft: #3b1816; --warn: #e6b85c; --warn-soft: #33280f;
  color-scheme: dark;
}
* { box-sizing: border-box; }
body {
  background: var(--paper); color: var(--ink); font: 400 15px/1.55 var(--body); margin: 0;
  padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px));
}
a { color: var(--accent); text-underline-offset: 2px; }
a:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
p { margin: 0; }
code { font: 500 0.88em/1.4 var(--mono); background: var(--paper); border: 1px solid var(--rule); border-radius: 3px; padding: 0 4px; overflow-wrap: anywhere; }
.bar { position: sticky; top: env(safe-area-inset-top, 0px); z-index: 2; background: var(--paper); border-bottom: 1px solid var(--rule); }
.bar-inner { max-width: 1040px; margin: 0 auto; padding-block: 10px; display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.bar-name { font: 700 14px/1.2 var(--display); letter-spacing: 0.02em; margin-right: auto; min-width: 0; overflow-wrap: anywhere; }
.bar-count { font: 500 12px/1 var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; }
button { font: 600 13px/1 var(--body); color: var(--ink); background: var(--sheet); border: 1px solid var(--rule); border-radius: 3px; padding: 8px 12px; cursor: pointer; }
button:hover { border-color: var(--accent); color: var(--accent); }
.deck { max-width: 1040px; margin: 0 auto; padding-block: 24px 64px; display: grid; gap: 28px; }
.slide { position: relative; background: var(--sheet); border: 1px solid var(--rule); border-radius: 4px; padding: clamp(20px, 4vw, 48px); display: grid; gap: 22px; align-content: start; min-width: 0; scroll-margin-top: 64px; overflow-wrap: anywhere; }
.slide-no { position: absolute; top: clamp(20px, 4vw, 48px); right: clamp(20px, 4vw, 48px); font: 500 12px/1 var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; }
.eyebrow { font: 500 12px/1.3 var(--mono); letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); padding-right: 64px; }
.eyebrow a { color: inherit; }
.sep { opacity: 0.5; padding: 0 4px; }
h1, h2 { font-family: var(--display); font-weight: 800; letter-spacing: -0.01em; text-wrap: balance; margin: 0; }
h1 { font-size: clamp(30px, 5.2vw, 54px); line-height: 1.04; }
h2 { font-size: clamp(24px, 3.4vw, 36px); line-height: 1.1; }
h3 { font: 600 12px/1.3 var(--body); letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); margin: 0 0 8px; }
.lede { font-size: clamp(16px, 1.8vw, 19px); max-width: 62ch; color: var(--muted); }
.muted { color: var(--muted); }
.chips { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.chip { display: inline-flex; align-items: center; gap: 4px; font: 500 12px/1 var(--mono); padding: 5px 8px; border-radius: 3px; white-space: nowrap; flex: none; overflow-wrap: normal; }
.chip a { color: inherit; }
.chip.ok { background: var(--ok-soft); color: var(--ok); }
.chip.bad { background: var(--bad-soft); color: var(--bad); }
.chip.warn { background: var(--warn-soft); color: var(--warn); }
.chip.accent { background: var(--accent-soft); color: var(--accent); }
.chip.plain { border: 1px solid var(--rule); color: var(--muted); }
.pips { display: inline-flex; gap: 4px; vertical-align: middle; }
.pip { width: 18px; height: 18px; border: 1.5px solid var(--rule); border-radius: 2px; display: inline-grid; place-items: center; font: 700 11px/1 var(--mono); color: var(--sheet); vertical-align: middle; }
.pip.pass { background: var(--ok); border-color: var(--ok); }
.pip.fail { background: var(--bad); border-color: var(--bad); }
.pip.block { background: var(--warn); border-color: var(--warn); }
.pip.wait { border-color: var(--accent); border-style: dashed; color: var(--accent); }
.legend { font-size: 13px; color: var(--muted); display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.sequence { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; counter-reset: seq; }
.sequence li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; padding-block: 8px; border-top: 1px solid var(--rule); }
.num { font: 600 13px/1.4 var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; }
.seq-title { font-weight: 500; min-width: 0; }
.meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 14px 24px; margin: 0; }
.meta dt { font: 600 11px/1.3 var(--body); letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
.meta dd { margin: 2px 0 0; min-width: 0; overflow-wrap: anywhere; }
.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 14px; font-variant-numeric: tabular-nums; }
th { text-align: left; font: 600 11px/1.3 var(--body); letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); padding: 0 12px 10px 0; white-space: nowrap; }
td { padding: 12px 12px 12px 0; border-top: 1px solid var(--rule); vertical-align: middle; }
.cols-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 22px 32px; }
.cols-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 22px 32px; }
.cols-3 > *, .cols-2 > * { min-width: 0; }
.cols-3 p + p, .round p + p { margin-top: 8px; }
.stack { display: grid; gap: 18px; align-content: start; }
ul.plain { margin: 0; padding-left: 1.1em; display: grid; gap: 6px; }
.files { display: flex; flex-wrap: wrap; gap: 6px; }
.round { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; padding-block: 12px; border-top: 1px solid var(--rule); }
.round > div { min-width: 0; display: grid; gap: 8px; }
.rlabel { font: 700 13px/1.6 var(--mono); color: var(--muted); }
.rhead { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.findings, .notes { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.findings li, .notes li { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.findings li > span, .notes li > span { min-width: 0; }
.groups { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 26px 36px; }
.group { min-width: 0; }
body.presenting .deck { max-width: 1180px; padding-block: 16px; }
body.presenting .slide { min-height: calc(100dvh - 90px); font-size: 17px; }
@media (max-width: 480px) { .slide-no { display: none; } .eyebrow { padding-right: 0; } }
@media (prefers-reduced-motion: no-preference) { html { scroll-behavior: smooth; } }
`;

const SCRIPT = `
(() => {
  const slides = [...document.querySelectorAll('.slide')];
  const toggle = document.getElementById('present');
  const prev = document.getElementById('prev');
  const next = document.getElementById('next');
  const count = document.getElementById('count');
  let at = 0;
  let presenting = false;
  const show = () => {
    slides.forEach((s, j) => { s.hidden = presenting && j !== at; });
    prev.hidden = next.hidden = !presenting;
    count.textContent = presenting ? (at + 1) + ' / ' + slides.length : slides.length + ' slides';
    toggle.textContent = presenting ? 'Exit' : 'Present';
    toggle.setAttribute('aria-pressed', String(presenting));
    document.body.classList.toggle('presenting', presenting);
    if (presenting) window.scrollTo(0, 0);
  };
  const go = (to) => { at = Math.max(0, Math.min(slides.length - 1, to)); show(); };
  const leave = () => { presenting = false; show(); slides[at].scrollIntoView({ block: 'start' }); };
  toggle.addEventListener('click', () => {
    if (presenting) return leave();
    const visible = slides.findIndex((s) => s.getBoundingClientRect().bottom > 90);
    at = visible < 0 ? 0 : visible;
    presenting = true;
    show();
  });
  prev.addEventListener('click', () => go(at - 1));
  next.addEventListener('click', () => go(at + 1));
  document.addEventListener('keydown', (e) => {
    if (!presenting || e.altKey || e.ctrlKey || e.metaKey) return;
    const keys = { ArrowRight: at + 1, PageDown: at + 1, ' ': at + 1, ArrowLeft: at - 1, PageUp: at - 1, Home: 0, End: slides.length - 1 };
    if (e.key === 'Escape') return leave();
    if (e.key in keys) { e.preventDefault(); go(keys[e.key]); }
  });
  show();
})();
`;

function render({ run, issues }, standalone) {
  const name = run.repo.split('/').pop();
  const nums = issues.map((i) => `#${i.meta.number}`);
  const title = `${name} issues ${nums.length <= 3 ? nums.join(' ') : `${nums[0]} to ${nums.at(-1)}`}`;
  const shown = issues.filter((i) => i.rounds.length || i.meta.merged);
  const slides = [
    coverSlide(run, issues),
    overviewSlide(run, issues),
    ...shown.map((i) => issueSlide(i, issues.indexOf(i), issues.length, run)),
    run.abort && abortSlide(run, issues),
    chainSlide(run, issues),
  ].filter(Boolean);
  const total = String(slides.length).padStart(2, '0');
  const head = `<title>${esc(title)}</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wght@600;700;800&family=IBM+Plex+Mono:wght@400;500;600;700&family=IBM+Plex+Sans:wght@400;500;600&display=swap">
<style>${CSS}</style>`;
  const body = `<header class="bar"><div class="bar-inner">
  <span class="bar-name">Tackle <span class="sep">/</span> ${esc(run.repo)}</span>
  <span class="bar-count" id="count">${slides.length} slides</span>
  <button type="button" id="prev" hidden aria-label="Previous slide">Prev</button>
  <button type="button" id="next" hidden aria-label="Next slide">Next</button>
  <button type="button" id="present" aria-pressed="false">Present</button>
</div></header>
<main class="deck">
${slides.map((s, i) => `<section class="slide" id="slide-${i + 1}"><span class="slide-no">${String(i + 1).padStart(2, '0')} / ${total}</span>${s}</section>`).join('\n')}
</main>
<script>${SCRIPT}</script>`;
  if (!standalone) return `${head}\n${body}\n`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
${head}
</head>
<body>
${body}
</body>
</html>
`;
}

function main(argv) {
  const [cmd, dirArg, ...rest] = argv;
  const lock = cmd === 'claim' || cmd === 'release';
  if (!['status', 'render', 'queue', 'claim', 'release'].includes(cmd) || !dirArg || (lock && !rest[0])) {
    console.error(
      'usage: tackle.mjs status <run-dir>\n       tackle.mjs render <run-dir> [--standalone] [--out <file>]\n' +
        '       tackle.mjs queue <repo-dir>\n       tackle.mjs claim|release <repo-dir> <lander id>',
    );
    return 2;
  }
  const dir = resolve(dirArg);
  try {
    if (cmd === 'queue' || lock) {
      const out = cmd === 'queue' ? queue(dir) : cmd === 'claim' ? claim(dir, rest[0]) : release(dir, rest[0]);
      console.log(JSON.stringify(out, null, 2));
      return 0;
    }
    const state = load(dir);
    if (cmd === 'status') {
      console.log(JSON.stringify(status(state), null, 2));
      return 0;
    }
    const outAt = rest.indexOf('--out');
    const out = outAt >= 0 ? resolve(rest[outAt + 1]) : join(dir, 'presentation.html');
    writeFileSync(out, render(state, rest.includes('--standalone')));
    console.log(out);
    return 0;
  } catch (e) {
    if (!(e instanceof Invalid)) throw e;
    console.error(`tackle ${cmd} refused: ${e.message}`);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
