import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LaneError } from "./errors.mjs";

/**
 * @typedef {import("./types.mjs").Io} Io
 */

/**
 * File operation kinds returned by `resolveFileOperations`.
 *
 * @type {Readonly<{ Copy: "copy", Symlink: "symlink" }>}
 */
export const FILE_OPERATION_KIND = Object.freeze({
  Copy: "copy",
  Symlink: "symlink",
});

/**
 * Maximum combined uncompressed transfer size (64 MiB) for one `sendFiles` call.
 */
export const TRANSFER_LIMIT = 64 * 1024 * 1024;

const INLINE_PAYLOAD_LIMIT = 4096;

const MKTEMP_SCRIPT =
  'const fs=require("node:fs"),os=require("node:os"),path=require("node:path");process.stdout.write(fs.mkdtempSync(path.join(os.tmpdir(),"lane-worker-")));';

const WORKER_SCRIPT = `"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
    throw err;
  }
}

function isWithin(canonicalRoot, targetPath) {
  const rel = path.relative(canonicalRoot, targetPath);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return false;
  return true;
}

function resolveMaybeBroken(p) {
  try {
    return fs.realpathSync(p);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      const meta = lstatOrNull(p);
      if (meta && meta.isSymbolicLink()) {
        return path.resolve(path.dirname(p), fs.readlinkSync(p));
      }
    }
    throw err;
  }
}

function removeEntry(p) {
  const meta = lstatOrNull(p);
  if (!meta) return;
  if (meta.isDirectory()) {
    fs.rmSync(p, { recursive: true, force: true });
  } else {
    fs.unlinkSync(p);
  }
}

function isSameEntry(a, b) {
  if (path.resolve(a) === path.resolve(b)) return true;
  if (path.basename(a) !== path.basename(b)) return false;
  try {
    return fs.realpathSync(path.dirname(a)) === fs.realpathSync(path.dirname(b));
  } catch {
    return false;
  }
}

function winLinkType(sourcePath) {
  if (process.platform !== "win32") return undefined;
  try {
    return fs.statSync(sourcePath).isDirectory() ? "dir" : "file";
  } catch {
    return "file";
  }
}

function escapeCharClass(ch) {
  return /[\\\\\\]^\\-]/.test(ch) ? "\\\\" + ch : ch;
}

function compileSegment(seg, pattern) {
  let re = "^";
  let i = 0;
  while (i < seg.length) {
    const ch = seg[i];
    if (ch === "*") {
      while (i + 1 < seg.length && seg[i + 1] === "*") i++;
      re += ".*";
      i++;
    } else if (ch === "?") {
      re += ".";
      i++;
    } else if (ch === "[") {
      let j = i + 1;
      let negated = false;
      if (j < seg.length && seg[j] === "!") {
        negated = true;
        j++;
      }
      if (j < seg.length && seg[j] === "]") {
        j++;
      }
      while (j < seg.length && seg[j] !== "]") {
        j++;
      }
      if (j >= seg.length) {
        throw new Error("Invalid glob pattern '" + pattern + "': unclosed character class '['");
      }
      const body = seg.slice(i + 1 + (negated ? 1 : 0), j);
      if (body.length === 0) {
        throw new Error("Invalid glob pattern '" + pattern + "': empty character class '[]'");
      }
      let cls = negated ? "[^" : "[";
      for (let k = 0; k < body.length; k++) {
        const c = body[k];
        if (k + 2 < body.length && body[k + 1] === "-") {
          const end = body[k + 2];
          if (c.charCodeAt(0) > end.charCodeAt(0)) {
            throw new Error(
              "Invalid glob pattern '" + pattern + "': invalid range '" + c + "-" + end + "'"
            );
          }
          cls += escapeCharClass(c) + "-" + escapeCharClass(end);
          k += 2;
        } else {
          cls += escapeCharClass(c);
        }
      }
      cls += "]";
      re += cls;
      i = j + 1;
    } else {
      re += ch.replace(/[.*+?^$()|{}\\[\\]\\\\]/g, "\\\\$&");
      i++;
    }
  }
  re += "$";
  const regex = new RegExp(re, "s");
  return (name) => regex.test(name);
}

function parsePattern(pattern, op) {
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw new Error("Invalid " + op + " pattern: pattern must be a non-empty string");
  }
  if (pattern.includes("\\0")) {
    throw new Error("Invalid " + op + " pattern: pattern must not contain NUL bytes");
  }
  const isAbsolutePattern =
    process.platform === "win32"
      ? /^(?:[\\\\/]|[A-Za-z]:)/.test(pattern)
      : /^(?:[\\\\/]|[A-Za-z]:\\\\)/.test(pattern);
  if (isAbsolutePattern) {
    throw new Error(
      "Path traversal detected for " + op + " pattern '" + pattern + "': pattern must be relative"
    );
  }
  const rawSegments = pattern.split(/[\\\\/]/);
  const segs = [];
  for (const seg of rawSegments) {
    if (seg === "..") {
      throw new Error(
        "Path traversal detected for " + op + " pattern '" + pattern + "': pattern must not contain '..'"
      );
    }
    if (seg === "" || seg === ".") continue;
    segs.push(seg);
  }
  if (segs.length === 0) {
    throw new Error("Invalid " + op + " pattern '" + pattern + "': pattern must name a relative path");
  }
  const requireDir = pattern.endsWith("/") || pattern.endsWith("\\\\");
  const tokens = [];
  for (const seg of segs) {
    if (seg === "**") {
      if (tokens.length > 0 && tokens[tokens.length - 1].kind === "globstar") continue;
      tokens.push({ kind: "globstar" });
    } else if (!seg.includes("*") && !seg.includes("?") && !seg.includes("[")) {
      tokens.push({ kind: "literal", value: seg });
    } else {
      tokens.push({ kind: "glob", match: compileSegment(seg, pattern) });
    }
  }
  return { tokens, requireDir };
}

function validateRelParts(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.includes("\\0")) {
    throw new Error("Invalid relative path: " + JSON.stringify(relPath));
  }
  const isAbs =
    process.platform === "win32"
      ? /^(?:[\\\\/]|[A-Za-z]:)/.test(relPath)
      : relPath.startsWith("/");
  if (isAbs) {
    throw new Error("Path traversal detected: path must be relative: " + relPath);
  }
  const parts = process.platform === "win32" ? relPath.split(/[\\\\/]/) : relPath.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") {
      throw new Error("Path traversal detected: invalid path component in " + relPath);
    }
  }
  return parts;
}

function readSortedDir(dirPath) {
  try {
    return fs.readdirSync(dirPath).sort(cmpStr);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return [];
    throw err;
  }
}

function resolvePattern(fromDir, canonicalFrom, parsed) {
  const seen = new Map();
  const tokens = parsed.tokens;
  const requireDir = parsed.requireDir;

  function recordMatch(relParts, fullPath) {
    if (requireDir) {
      try {
        if (!fs.statSync(fullPath).isDirectory()) return;
      } catch {
        return;
      }
    }
    const relPath = relParts.join("/");
    validateRelParts(relPath);
    if (!seen.has(relPath)) {
      seen.set(relPath, { relPath, parts: relParts.slice(), fullPath });
    }
  }

  function walk(curDir, relParts, segIdx, visited) {
    if (segIdx >= tokens.length) {
      if (relParts.length > 0) recordMatch(relParts, curDir);
      return;
    }
    const token = tokens[segIdx];
    const isLast = segIdx === tokens.length - 1;

    if (token.kind === "globstar") {
      if (!isLast) {
        walk(curDir, relParts, segIdx + 1, visited);
      }
      const entries = readSortedDir(curDir);
      for (const name of entries) {
        const childPath = path.join(curDir, name);
        const childParts = relParts.concat(name);
        const lmeta = lstatOrNull(childPath);
        if (!lmeta) continue;
        let isDir = false;
        let realChild = null;
        if (lmeta.isDirectory()) {
          isDir = true;
          try {
            realChild = fs.realpathSync(childPath);
          } catch {
            isDir = false;
          }
        } else if (lmeta.isSymbolicLink()) {
          let smeta = null;
          try {
            smeta = fs.statSync(childPath);
          } catch {
            smeta = null;
          }
          if (smeta && smeta.isDirectory()) {
            try {
              realChild = fs.realpathSync(childPath);
              isDir = true;
            } catch {
              isDir = false;
            }
          }
        }
        if (isDir && realChild && !visited.has(realChild)) {
          if (isLast) {
            recordMatch(childParts, childPath);
          }
          visited.add(realChild);
          walk(childPath, childParts, segIdx, visited);
          visited.delete(realChild);
        }
      }
      return;
    }

    if (token.kind === "literal") {
      const childPath = path.join(curDir, token.value);
      const lmeta = lstatOrNull(childPath);
      if (!lmeta) return;
      const childParts = relParts.concat(token.value);
      if (isLast) {
        recordMatch(childParts, childPath);
        return;
      }
      let smeta = null;
      try {
        smeta = fs.statSync(childPath);
      } catch {
        return;
      }
      if (smeta.isDirectory()) {
        walk(childPath, childParts, segIdx + 1, visited);
      }
      return;
    }

    const entries = readSortedDir(curDir);
    for (const name of entries) {
      if (!token.match(name)) continue;
      const childPath = path.join(curDir, name);
      const childParts = relParts.concat(name);
      if (isLast) {
        recordMatch(childParts, childPath);
        continue;
      }
      let smeta = null;
      try {
        smeta = fs.statSync(childPath);
      } catch {
        continue;
      }
      if (smeta.isDirectory()) {
        walk(childPath, childParts, segIdx + 1, visited);
      }
    }
  }

  walk(fromDir, [], 0, new Set([canonicalFrom]));
  return Array.from(seen.values()).sort((a, b) => cmpStr(a.relPath, b.relPath));
}

function resolveAllPatterns(fromDir, copyPatterns, symlinkPatterns) {
  const parsedCopy = copyPatterns.map((p) => parsePattern(p, "copy"));
  const parsedSymlink = symlinkPatterns.map((p) => parsePattern(p, "symlink"));

  let canonicalFrom = null;
  try {
    canonicalFrom = fs.realpathSync(fromDir);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { copyMatches: [], symlinkMatches: [] };
    }
    throw err;
  }

  const copyMatches = [];
  for (const parsed of parsedCopy) {
    const hits = resolvePattern(fromDir, canonicalFrom, parsed);
    for (const hit of hits) copyMatches.push(hit);
  }

  const symlinkMatches = [];
  for (const parsed of parsedSymlink) {
    const hits = resolvePattern(fromDir, canonicalFrom, parsed);
    for (const hit of hits) symlinkMatches.push(hit);
  }

  return { copyMatches, symlinkMatches };
}

function ensureParentWithin(rootDir, canonicalRoot, relPath) {
  const parts = validateRelParts(relPath);
  let cur = rootDir;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]);
    const meta = lstatOrNull(cur);
    if (!meta) {
      fs.mkdirSync(cur);
      continue;
    }
    if (meta.isSymbolicLink()) {
      const resolved = resolveMaybeBroken(cur);
      if (!isWithin(canonicalRoot, resolved)) {
        throw new Error(
          "Path traversal detected: ancestor '" + cur + "' for '" + relPath + "' escapes '" + rootDir + "'"
        );
      }
      let smeta = null;
      try {
        smeta = fs.statSync(cur);
      } catch {
        smeta = null;
      }
      if (!smeta || !smeta.isDirectory()) {
        throw new Error("Cannot create parent directory '" + cur + "' for '" + relPath + "'");
      }
    } else if (!meta.isDirectory()) {
      throw new Error("Cannot create parent directory '" + cur + "': path exists as a file");
    } else {
      const realCur = fs.realpathSync(cur);
      if (!isWithin(canonicalRoot, realCur)) {
        throw new Error(
          "Path traversal detected: ancestor '" + cur + "' for '" + relPath + "' escapes '" + rootDir + "'"
        );
      }
    }
  }
}

function seedExists(seedDir, canonicalSeedDir, relPath) {
  const parts = validateRelParts(relPath);
  let cur = seedDir;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    const meta = lstatOrNull(cur);
    if (!meta) return false;
    if (i === parts.length - 1) return true;
    const resolved = resolveMaybeBroken(cur);
    if (!isWithin(canonicalSeedDir, resolved)) {
      throw new Error(
        "Path traversal detected: seed ancestor '" + cur + "' for '" + relPath + "' escapes '" + seedDir + "'"
      );
    }
  }
  return false;
}

function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const names = fs.readdirSync(srcDir).sort(cmpStr);
  for (const name of names) {
    const src = path.join(srcDir, name);
    const dst = path.join(dstDir, name);
    if (isSameEntry(src, dst)) continue;
    const sMeta = fs.lstatSync(src);
    const dMeta = lstatOrNull(dst);

    if (sMeta.isSymbolicLink()) {
      if (dMeta) removeEntry(dst);
      const target = fs.readlinkSync(src);
      fs.symlinkSync(target, dst, winLinkType(src));
    } else if (sMeta.isDirectory()) {
      if (dMeta && !dMeta.isDirectory()) removeEntry(dst);
      copyDirRecursive(src, dst);
    } else if (sMeta.isFile()) {
      if (dMeta) removeEntry(dst);
      fs.copyFileSync(src, dst);
      try {
        fs.chmodSync(dst, sMeta.mode & 0o777);
      } catch {}
    }
  }
}

function collectTree(srcPath, relPath, follow) {
  const entries = [];
  let treeSize = 0;

  function visit(curPath, curRel, shouldFollow) {
    const meta = shouldFollow ? fs.statSync(curPath) : fs.lstatSync(curPath);
    if (meta.isSymbolicLink()) {
      const target = fs.readlinkSync(curPath);
      let isDir = false;
      try {
        isDir = fs.statSync(curPath).isDirectory();
      } catch {
        isDir = false;
      }
      entries.push({ kind: "symlink", relPath: curRel, target, isDir });
    } else if (meta.isDirectory()) {
      entries.push({ kind: "dir", relPath: curRel });
      const names = fs.readdirSync(curPath).sort(cmpStr);
      for (const name of names) {
        visit(path.join(curPath, name), curRel + "/" + name, false);
      }
    } else if (meta.isFile()) {
      treeSize += meta.size;
      entries.push({
        kind: "file",
        relPath: curRel,
        localSource: curPath,
        size: meta.size,
        mode: meta.mode & 0o777,
      });
    }
  }

  visit(srcPath, relPath, follow);
  return { treeSize, entries };
}

function prepareTree(rootDir, entries) {
  fs.mkdirSync(rootDir, { recursive: true });
  const canonicalRoot = fs.realpathSync(rootDir);
  const fileTargets = {};

  for (const entry of entries) {
    const parts = validateRelParts(entry.relPath);
    const destPath = path.join(rootDir, ...parts);
    ensureParentWithin(rootDir, canonicalRoot, entry.relPath);
    const dMeta = lstatOrNull(destPath);

    if (entry.kind === "dir") {
      if (dMeta && !dMeta.isDirectory()) removeEntry(destPath);
      fs.mkdirSync(destPath, { recursive: true });
    } else if (entry.kind === "file") {
      if (dMeta && dMeta.isDirectory()) removeEntry(destPath);
      fileTargets[entry.relPath] = destPath;
    } else if (entry.kind === "symlink") {
      if (dMeta) removeEntry(destPath);
      const linkType = process.platform === "win32" ? (entry.isDir ? "dir" : "file") : undefined;
      fs.symlinkSync(entry.target, destPath, linkType);
    }
  }

  return fileTargets;
}

function handle(req) {
  switch (req.action) {
    case "resolve": {
      const { copyMatches, symlinkMatches } = resolveAllPatterns(req.from, req.copy, req.symlink);
      const ops = [];
      for (const m of copyMatches) {
        ops.push({
          source: path.join(req.from, ...m.parts),
          destination: path.join(req.to, ...m.parts),
          kind: "copy",
        });
      }
      for (const m of symlinkMatches) {
        ops.push({
          source: path.join(req.from, ...m.parts),
          destination: path.join(req.to, ...m.parts),
          kind: "symlink",
        });
      }
      return ops;
    }

    case "sync": {
      const { copyMatches, symlinkMatches } = resolveAllPatterns(req.from, req.copy, req.symlink);
      if (copyMatches.length === 0 && symlinkMatches.length === 0) {
        return { copied: 0, symlinked: 0 };
      }
      fs.mkdirSync(req.to, { recursive: true });
      const canonicalTo = fs.realpathSync(req.to);
      let copied = 0;
      let symlinked = 0;

      for (const m of copyMatches) {
        const srcPath = m.fullPath;
        const destPath = path.join(req.to, ...m.parts);
        if (isSameEntry(srcPath, destPath)) continue;
        ensureParentWithin(req.to, canonicalTo, m.relPath);
        const sMeta = fs.statSync(srcPath);
        const dMeta = lstatOrNull(destPath);
        if (sMeta.isDirectory()) {
          let copySrc = srcPath;
          if (dMeta && dMeta.isSymbolicLink()) {
            copySrc = fs.realpathSync(srcPath);
            fs.unlinkSync(destPath);
          } else if (dMeta && !dMeta.isDirectory()) {
            throw new Error(
              "Failed to copy directory '" + srcPath + "' to '" + destPath + "': File exists"
            );
          }
          copyDirRecursive(copySrc, destPath);
          copied++;
        } else if (sMeta.isFile()) {
          if (dMeta && dMeta.isDirectory()) {
            throw new Error(
              "Failed to copy file '" + srcPath + "' to '" + destPath + "': Is a directory"
            );
          }
          let copySrc = srcPath;
          if (dMeta && dMeta.isSymbolicLink()) {
            copySrc = fs.realpathSync(srcPath);
            fs.unlinkSync(destPath);
          }
          fs.copyFileSync(copySrc, destPath);
          try {
            fs.chmodSync(destPath, sMeta.mode & 0o777);
          } catch {}
          copied++;
        }
      }

      for (const m of symlinkMatches) {
        const srcPath = m.fullPath;
        const destPath = path.join(req.to, ...m.parts);
        if (isSameEntry(srcPath, destPath)) continue;
        ensureParentWithin(req.to, canonicalTo, m.relPath);
        const relTarget = path.relative(path.dirname(path.resolve(destPath)), path.resolve(srcPath));
        const dMeta = lstatOrNull(destPath);
        if (dMeta && dMeta.isSymbolicLink() && fs.readlinkSync(destPath) === relTarget) {
          symlinked++;
          continue;
        }
        if (dMeta) removeEntry(destPath);
        fs.symlinkSync(relTarget, destPath, winLinkType(srcPath));
        symlinked++;
      }

      return { copied, symlinked };
    }

    case "linkClaude": {
      const srcPath = path.join(req.from, "CLAUDE.local.md");
      if (!fs.existsSync(srcPath)) return { linked: false };
      const destPath = path.join(req.to, "CLAUDE.local.md");
      if (isSameEntry(srcPath, destPath)) return { linked: false };
      if (lstatOrNull(destPath) !== null) return { linked: false };
      fs.mkdirSync(req.to, { recursive: true });
      const relTarget = path.relative(path.resolve(req.to), path.resolve(srcPath));
      fs.symlinkSync(relTarget, destPath, process.platform === "win32" ? "file" : undefined);
      return { linked: true };
    }

    case "planLocal": {
      const { copyMatches, symlinkMatches } = resolveAllPatterns(req.from, req.copy, req.symlink);
      const items = [];
      function parentIdentity(fullPath) {
        const dir = fs.realpathSync.native(path.dirname(fullPath));
        const st = fs.statSync(dir, { bigint: true });
        return { parentReal: dir, parentDev: String(st.dev), parentIno: String(st.ino) };
      }
      for (const m of copyMatches) {
        items.push({ kind: "copy", relPath: m.relPath, localPath: m.fullPath, ...parentIdentity(m.fullPath) });
      }
      for (const m of symlinkMatches) {
        items.push({ kind: "symlink", relPath: m.relPath, localPath: m.fullPath, ...parentIdentity(m.fullPath) });
      }
      return { host: os.hostname(), items };
    }

    case "collectTrees": {
      return req.items.map((item) => {
        const tree = collectTree(item.localPath, item.relPath, true);
        return {
          kind: item.kind,
          relPath: item.relPath,
          treeSize: tree.treeSize,
          entries: tree.entries,
        };
      });
    }

    case "probeHost": {
      const sameEntries = [];
      if (req.localHost && os.hostname() === req.localHost && lstatOrNull(req.to)) {
        const normalizeReal = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
        for (const c of req.candidates || []) {
          const parts = validateRelParts(c.relPath);
          const destParent = path.dirname(path.join(req.to, ...parts));
          try {
            const st = fs.statSync(destParent, { bigint: true });
            if (st.ino !== 0n && c.parentIno !== "0") {
              if (String(st.dev) === c.parentDev && String(st.ino) === c.parentIno) {
                sameEntries.push(c.relPath);
              }
            } else {
              const destParentReal = fs.realpathSync.native(destParent);
              if (normalizeReal(destParentReal) === normalizeReal(c.parentReal)) {
                sameEntries.push(c.relPath);
              }
            }
          } catch {}
        }
      }
      const sameSet = new Set(sameEntries);
      const existingSeeds = [];
      if (req.symlinkPaths && req.symlinkPaths.length > 0 && lstatOrNull(req.seedDir)) {
        const canonicalSeedDir = fs.realpathSync(req.seedDir);
        for (const relPath of req.symlinkPaths) {
          if (sameSet.has(relPath)) continue;
          if (seedExists(req.seedDir, canonicalSeedDir, relPath)) {
            existingSeeds.push(relPath);
          }
        }
      }
      return { existingSeeds, sameEntries };
    }

    case "prepareCopies": {
      const fileTargets = prepareTree(req.root, req.entries);
      return { fileTargets };
    }

    case "initSeedStage": {
      fs.mkdirSync(req.seedDir, { recursive: true });
      const stageDir = path.join(req.seedDir, ".lane-seed-" + crypto.randomBytes(8).toString("hex"));
      fs.mkdirSync(stageDir);
      try {
        const fileTargets = prepareTree(stageDir, req.entries);
        return { stageDir, fileTargets };
      } catch (err) {
        fs.rmSync(stageDir, { recursive: true, force: true });
        throw err;
      }
    }

    case "commitSeedStage": {
      const canonicalSeedDir = fs.realpathSync(req.seedDir);
      const sortedRoots = req.roots
        .slice()
        .sort((a, b) => a.split("/").length - b.split("/").length || cmpStr(a, b));
      const settled = [];
      try {
        for (const relPath of sortedRoots) {
          if (settled.some((prefix) => relPath === prefix || relPath.startsWith(prefix + "/"))) {
            continue;
          }
          const parts = validateRelParts(relPath);
          if (!seedExists(req.seedDir, canonicalSeedDir, relPath)) {
            ensureParentWithin(req.seedDir, canonicalSeedDir, relPath);
            const stagedPath = path.join(req.stageDir, ...parts);
            const targetPath = path.join(req.seedDir, ...parts);
            fs.renameSync(stagedPath, targetPath);
          }
          settled.push(relPath);
        }
      } finally {
        fs.rmSync(req.stageDir, { recursive: true, force: true });
      }
      return { committed: true };
    }

    case "cleanupDir": {
      fs.rmSync(req.dir, { recursive: true, force: true });
      return { cleaned: true };
    }

    case "linkSeeds": {
      fs.mkdirSync(req.to, { recursive: true });
      const canonicalTo = fs.realpathSync(req.to);
      const canonicalSeedDir = fs.realpathSync(req.seedDir);
      for (const relPath of req.paths) {
        const parts = validateRelParts(relPath);
        seedExists(req.seedDir, canonicalSeedDir, relPath);
        ensureParentWithin(req.to, canonicalTo, relPath);
        const srcPath = path.join(req.seedDir, ...parts);
        const destPath = path.join(req.to, ...parts);
        const relTarget = path.relative(path.dirname(path.resolve(destPath)), path.resolve(srcPath));
        const dMeta = lstatOrNull(destPath);
        if (dMeta && dMeta.isSymbolicLink() && fs.readlinkSync(destPath) === relTarget) {
          continue;
        }
        if (dMeta) removeEntry(destPath);
        fs.symlinkSync(relTarget, destPath, winLinkType(srcPath));
      }
      return { linked: req.paths.length };
    }

    case "appendExclude": {
      fs.mkdirSync(path.dirname(req.excludePath), { recursive: true });
      let existing = "";
      try {
        existing = fs.readFileSync(req.excludePath, "utf8");
      } catch (err) {
        if (!err || err.code !== "ENOENT") throw err;
      }
      const existingLines = new Set(existing.split(/\\r?\\n/));
      const toAppend = req.entries.filter((line) => !existingLines.has(line));
      if (toAppend.length > 0) {
        const prefix = existing.length > 0 && !existing.endsWith("\\n") ? "\\n" : "";
        fs.appendFileSync(req.excludePath, prefix + toAppend.join("\\n") + "\\n", "utf8");
      }
      return { added: toAppend.length };
    }

    default:
      throw new Error("Unknown file worker action: " + String(req.action));
  }
}

let cleanupPayloadDir = null;
try {
  let raw;
  if (process.argv[1] === "--file") {
    const payloadFile = process.argv[2];
    cleanupPayloadDir = path.dirname(payloadFile);
    raw = fs.readFileSync(payloadFile, "utf8");
  } else if (process.argv[1] === "--json") {
    raw = process.argv[2];
  } else {
    raw = process.argv[1];
  }
  const payload = JSON.parse(raw);
  const result = handle(payload);
  process.stdout.write(JSON.stringify(result));
} catch (err) {
  process.stderr.write(err && err.message ? err.message : String(err));
  process.exitCode = 1;
} finally {
  if (cleanupPayloadDir) {
    try {
      fs.rmSync(cleanupPayloadDir, { recursive: true, force: true });
    } catch {}
  }
}
`;

/**
 * @typedef {{ kind: "dir", relPath: string }
 *   | { kind: "file", relPath: string, localSource: string, size: number, mode: number }
 *   | { kind: "symlink", relPath: string, target: string, isDir: boolean }} CollectedEntry
 */

/**
 * @param {Io} io
 * @param {Record<string, unknown>} payload
 * @returns {Promise<unknown>}
 */
async function runWorker(io, payload) {
  const serialized = JSON.stringify(payload);
  let res;
  if (serialized.length <= INLINE_PAYLOAD_LIMIT) {
    try {
      res = await io.exec(["node", "-e", WORKER_SCRIPT, "--", "--json", serialized], {});
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new LaneError("error", `file operation failed (${payload.action}): ${reason}`);
    }
  } else {
    let localDir = null;
    let hostDir = null;
    let workerSucceeded = false;
    try {
      localDir = await mkdtemp(join(tmpdir(), "lane-worker-local-"));
      const localPayload = join(localDir, "payload.json");
      await writeFile(localPayload, serialized, "utf8");

      const mkRes = await io.exec(["node", "-e", MKTEMP_SCRIPT], {});
      if (mkRes.code !== 0 || !mkRes.stdout.trim()) {
        const detail = mkRes.stderr.trim() || `exit code ${mkRes.code}`;
        throw new LaneError("error", `failed to create worker temp directory: ${detail}`);
      }
      hostDir = mkRes.stdout.trim();
      const hostPayload = `${hostDir.replace(/[\\/]+$/, "")}/payload.json`;
      await putFile(io, localPayload, hostPayload);
      res = await io.exec(["node", "-e", WORKER_SCRIPT, "--", "--file", hostPayload], {});
      workerSucceeded = res.code === 0;
    } catch (err) {
      if (err instanceof LaneError) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      throw new LaneError("error", `file operation failed (${payload.action}): ${reason}`);
    } finally {
      if (localDir) {
        try {
          await rm(localDir, { recursive: true, force: true });
        } catch {}
      }
      if (hostDir && !workerSucceeded) {
        try {
          await io.exec(
            ["node", "-e", 'require("node:fs").rmSync(process.argv[1],{recursive:true,force:true})', "--", hostDir],
            {},
          );
        } catch {}
      }
    }
  }
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.code}`;
    throw new LaneError("error", detail);
  }
  if (!res.stdout) return null;
  try {
    return JSON.parse(res.stdout);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new LaneError("error", `invalid file worker response (${payload.action}): ${reason}`);
  }
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string}
 */
function requirePathArg(value, name) {
  if (typeof value !== "string" || value.length === 0) {
    throw new LaneError("error", `'${name}' must be a non-empty path string`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string[]}
 */
function normalizePatternList(value, name) {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    throw new LaneError("error", `'${name}' must be an array of patterns`);
  }
  return value;
}

/**
 * @param {Io} hostIo
 * @param {string} localSource
 * @param {string} hostDest
 * @returns {Promise<void>}
 */
async function putFile(hostIo, localSource, hostDest) {
  try {
    await hostIo.put(localSource, hostDest);
  } catch (err) {
    if (err instanceof LaneError) throw err;
    const reason = err instanceof Error ? err.message : String(err);
    throw new LaneError("error", `failed to transfer '${localSource}' to '${hostDest}': ${reason}`);
  }
}

/**
 * @param {Io} io
 * @param {string} cwd
 * @param {string[]} paths
 * @returns {Promise<Set<string>>}
 */
async function gitIgnoredPaths(io, cwd, paths) {
  if (paths.length === 0) return new Set();
  try {
    const res = await io.exec(
      ["git", "-c", "core.quotePath=false", "check-ignore", "--", ...paths],
      { cwd },
    );
    if (res.code !== 0 || !res.stdout) return new Set();
    return new Set(res.stdout.split(/\r?\n/).filter((line) => line.length > 0));
  } catch {
    return new Set();
  }
}

/**
 * @param {Io} local
 * @param {Io} hostIo
 * @param {string} from
 * @param {string} to
 * @param {string[]} selectedPaths
 * @returns {Promise<void>}
 */
async function updateRemoteGitExclude(local, hostIo, from, to, selectedPaths) {
  if (selectedPaths.length === 0) return;

  const uniqueSelected = [...new Set(selectedPaths)];
  const ignoredLocal = await gitIgnoredPaths(local, from, uniqueSelected);
  const localIgnoredList = uniqueSelected.filter((p) => ignoredLocal.has(p));
  if (localIgnoredList.length === 0) return;

  let topRes;
  try {
    topRes = await hostIo.exec(["git", "rev-parse", "--show-toplevel"], { cwd: to });
  } catch {
    return;
  }
  if (topRes.code !== 0) return;
  const worktreeRoot = topRes.stdout.trim();
  if (worktreeRoot.length === 0) return;

  let prefix = "";
  try {
    const prefixRes = await hostIo.exec(["git", "rev-parse", "--show-prefix"], { cwd: to });
    if (prefixRes.code === 0) {
      prefix = prefixRes.stdout.replace(/[\r\n]+$/, "");
    }
  } catch {
    return;
  }

  let excludeRes;
  try {
    excludeRes = await hostIo.exec(
      ["git", "rev-parse", "--path-format=absolute", "--git-path", "info/exclude"],
      { cwd: worktreeRoot },
    );
  } catch {
    return;
  }
  if (excludeRes.code !== 0) return;
  const excludePath = excludeRes.stdout.trim();
  if (excludePath.length === 0) return;

  const repoRelPaths = localIgnoredList.map((p) => (prefix.length > 0 ? `${prefix}${p}` : p));
  const alreadyIgnored = await gitIgnoredPaths(hostIo, worktreeRoot, repoRelPaths);
  const missing = repoRelPaths.filter((p) => !alreadyIgnored.has(p));
  if (missing.length === 0) return;

  await runWorker(hostIo, {
    action: "appendExclude",
    excludePath,
    entries: missing.map((p) => `/${p}`),
  });
}

/**
 * Resolve validated `{ source, destination, kind }` entries without modifying disk.
 *
 * @param {Io} io
 * @param {{ from: string, to: string, copy?: string[], symlink?: string[] }} opts
 * @returns {Promise<Array<{ source: string, destination: string, kind: "copy" | "symlink" }>>}
 */
export async function resolveFileOperations(io, opts) {
  if (!opts || typeof opts !== "object") {
    throw new LaneError("error", "resolveFileOperations requires an options object");
  }
  const from = requirePathArg(opts.from, "from");
  const to = requirePathArg(opts.to, "to");
  const copy = normalizePatternList(opts.copy, "copy");
  const symlink = normalizePatternList(opts.symlink, "symlink");
  return runWorker(io, { action: "resolve", from, to, copy, symlink });
}

/**
 * Symlink git-ignored `CLAUDE.local.md` from `from` into `to` when absent at destination.
 *
 * @param {Io} io
 * @param {{ from: string, to: string }} opts
 * @returns {Promise<boolean>}
 */
export async function symlinkClaudeLocalMd(io, opts) {
  if (!opts || typeof opts !== "object") {
    throw new LaneError("error", "symlinkClaudeLocalMd requires an options object");
  }
  const from = requirePathArg(opts.from, "from");
  const to = requirePathArg(opts.to, "to");

  let ignored = false;
  try {
    const res = await io.exec(["git", "check-ignore", "-q", "CLAUDE.local.md"], { cwd: from });
    ignored = res.code === 0;
  } catch {
    return false;
  }
  if (!ignored) return false;

  const result = await runWorker(io, { action: "linkClaude", from, to });
  return Boolean(result?.linked);
}

/**
 * Copy and symlink configured project files on one machine, then auto-link `CLAUDE.local.md`.
 *
 * @param {Io} io
 * @param {{ from: string, to: string, copy?: string[], symlink?: string[] }} opts
 * @returns {Promise<void>}
 */
export async function syncFiles(io, opts) {
  if (!opts || typeof opts !== "object") {
    throw new LaneError("error", "syncFiles requires an options object");
  }
  const from = requirePathArg(opts.from, "from");
  const to = requirePathArg(opts.to, "to");
  const copy = normalizePatternList(opts.copy, "copy");
  const symlink = normalizePatternList(opts.symlink, "symlink");

  await runWorker(io, { action: "sync", from, to, copy, symlink });
  await symlinkClaudeLocalMd(io, { from, to });
}

/**
 * Transfer `remote_files` from this machine (`local`) to a remote host worktree (`hostIo`).
 *
 * @param {Io} local
 * @param {Io} hostIo
 * @param {{
 *   from: string,
 *   to: string,
 *   seedDir: string,
 *   copy?: string[],
 *   symlink?: string[],
 *   limitBytes?: number,
 *   onSkip?: (info: { setting: "remote_files.copy" | "remote_files.symlink", path: string, size: number, limit: number }) => void,
 * }} opts
 * @returns {Promise<void>}
 */
export async function sendFiles(local, hostIo, opts) {
  if (!opts || typeof opts !== "object") {
    throw new LaneError("error", "sendFiles requires an options object");
  }
  const from = requirePathArg(opts.from, "from");
  const to = requirePathArg(opts.to, "to");
  const seedDir = requirePathArg(opts.seedDir, "seedDir");
  const copy = normalizePatternList(opts.copy, "copy");
  const symlink = normalizePatternList(opts.symlink, "symlink");
  const limitBytes = opts.limitBytes === undefined ? TRANSFER_LIMIT : opts.limitBytes;
  const onSkip = opts.onSkip;

  if (typeof limitBytes !== "number" || !Number.isFinite(limitBytes) || limitBytes < 0) {
    throw new LaneError("error", "'limitBytes' must be a non-negative finite number");
  }

  if (copy.length === 0 && symlink.length === 0) {
    return;
  }

  const plan = await runWorker(local, { action: "planLocal", from, copy, symlink });
  /** @type {Array<{ kind: "copy" | "symlink", relPath: string, localPath: string, parentReal: string, parentDev: string, parentIno: string }>} */
  const rawItems = plan?.items ?? [];
  if (rawItems.length === 0) {
    return;
  }

  const symlinkRelPaths = [...new Set(rawItems.filter((i) => i.kind === "symlink").map((i) => i.relPath))];
  const uniqueCandidates = [];
  /** @type {Set<string>} */
  const seenCandidates = new Set();
  for (const item of rawItems) {
    if (seenCandidates.has(item.relPath)) continue;
    seenCandidates.add(item.relPath);
    uniqueCandidates.push({
      relPath: item.relPath,
      parentReal: item.parentReal,
      parentDev: item.parentDev,
      parentIno: item.parentIno,
    });
  }

  const probe = await runWorker(hostIo, {
    action: "probeHost",
    to,
    seedDir,
    symlinkPaths: symlinkRelPaths,
    localHost: plan?.host ?? "",
    candidates: uniqueCandidates,
  });
  /** @type {Set<string>} */
  const sameEntries = new Set(probe?.sameEntries ?? []);
  /** @type {Set<string>} */
  const cachedSeeds = new Set(probe?.existingSeeds ?? []);

  const items = rawItems.filter((item) => !sameEntries.has(item.relPath));
  if (items.length === 0) {
    return;
  }

  /** @type {Array<{ kind: "copy" | "symlink", relPath: string, localPath: string }>} */
  const toCollect = [];
  /** @type {Set<string>} */
  const queuedSeeds = new Set();
  for (const item of items) {
    if (item.kind === "symlink") {
      if (cachedSeeds.has(item.relPath) || queuedSeeds.has(item.relPath)) continue;
      queuedSeeds.add(item.relPath);
    }
    toCollect.push(item);
  }

  /** @type {Map<string, { treeSize: number, entries: CollectedEntry[] }>} */
  const collectedMap = new Map();
  if (toCollect.length > 0) {
    const collected = /** @type {Array<{ kind: "copy" | "symlink", relPath: string, treeSize: number, entries: CollectedEntry[] }>} */ (
      await runWorker(local, { action: "collectTrees", items: toCollect })
    );
    for (const tree of collected) {
      collectedMap.set(`${tree.kind}:${tree.relPath}`, {
        treeSize: tree.treeSize,
        entries: tree.entries,
      });
    }
  }

  let budget = limitBytes;
  /** @type {CollectedEntry[]} */
  const copyEntries = [];
  /** @type {Array<{ relPath: string, entries: CollectedEntry[] }>} */
  const missingSeedItems = [];
  /** @type {string[]} */
  const selectedSymlinks = [];
  /** @type {Set<string>} */
  const selectedSymlinkSet = new Set();
  /** @type {string[]} */
  const selectedAll = [];
  /** @type {Set<string>} */
  const seededThisRun = new Set();

  for (const item of items) {
    if (item.kind === "symlink" && (cachedSeeds.has(item.relPath) || seededThisRun.has(item.relPath))) {
      if (!selectedSymlinkSet.has(item.relPath)) {
        selectedSymlinkSet.add(item.relPath);
        selectedSymlinks.push(item.relPath);
      }
      selectedAll.push(item.relPath);
      continue;
    }

    const collected = collectedMap.get(`${item.kind}:${item.relPath}`);
    if (!collected) continue;

    /** @type {"remote_files.copy" | "remote_files.symlink"} */
    const setting = item.kind === "copy" ? "remote_files.copy" : "remote_files.symlink";
    if (collected.treeSize > budget) {
      if (typeof onSkip === "function") {
        onSkip({ setting, path: item.relPath, size: collected.treeSize, limit: limitBytes });
      }
      continue;
    }

    budget -= collected.treeSize;
    selectedAll.push(item.relPath);

    if (item.kind === "copy") {
      copyEntries.push(...collected.entries);
    } else {
      seededThisRun.add(item.relPath);
      missingSeedItems.push({ relPath: item.relPath, entries: collected.entries });
      if (!selectedSymlinkSet.has(item.relPath)) {
        selectedSymlinkSet.add(item.relPath);
        selectedSymlinks.push(item.relPath);
      }
    }
  }

  if (copyEntries.length > 0) {
    const prep = await runWorker(hostIo, {
      action: "prepareCopies",
      root: to,
      entries: copyEntries.map((e) =>
        e.kind === "symlink"
          ? { kind: "symlink", relPath: e.relPath, target: e.target, isDir: e.isDir }
          : { kind: e.kind, relPath: e.relPath },
      ),
    });
    const fileTargets = prep?.fileTargets ?? {};
    for (const entry of copyEntries) {
      if (entry.kind === "file") {
        const hostDest = fileTargets[entry.relPath];
        if (typeof hostDest !== "string" || hostDest.length === 0) {
          throw new LaneError("error", `missing prepared destination for '${entry.relPath}'`);
        }
        await putFile(hostIo, entry.localSource, hostDest);
      }
    }
  }

  if (missingSeedItems.length > 0) {
    const seedEntries = missingSeedItems.flatMap((s) => s.entries);
    const seedRoots = missingSeedItems.map((s) => s.relPath);
    const staged = await runWorker(hostIo, {
      action: "initSeedStage",
      seedDir,
      entries: seedEntries.map((e) =>
        e.kind === "symlink"
          ? { kind: "symlink", relPath: e.relPath, target: e.target, isDir: e.isDir }
          : { kind: e.kind, relPath: e.relPath },
      ),
    });
    const stageDir = staged?.stageDir;
    const fileTargets = staged?.fileTargets ?? {};
    let committed = false;
    try {
      for (const entry of seedEntries) {
        if (entry.kind === "file") {
          const stagedDest = fileTargets[entry.relPath];
          if (typeof stagedDest !== "string" || stagedDest.length === 0) {
            throw new LaneError("error", `missing staged destination for '${entry.relPath}'`);
          }
          await putFile(hostIo, entry.localSource, stagedDest);
        }
      }
      await runWorker(hostIo, {
        action: "commitSeedStage",
        seedDir,
        stageDir,
        roots: seedRoots,
      });
      committed = true;
    } finally {
      if (!committed && typeof stageDir === "string" && stageDir.length > 0) {
        try {
          await runWorker(hostIo, { action: "cleanupDir", dir: stageDir });
        } catch {
        }
      }
    }
  }

  if (selectedSymlinks.length > 0) {
    await runWorker(hostIo, {
      action: "linkSeeds",
      seedDir,
      to,
      paths: selectedSymlinks,
    });
  }

  await updateRemoteGitExclude(local, hostIo, from, to, selectedAll);
}
