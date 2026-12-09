import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

import { ParityRefusalError, isRelativeSafePath } from "./policy.mjs";

export function ensureRealDir(dirPath) {
  mkdirSync(dirPath, { recursive: true });
  return realpathSync(dirPath);
}

export function joinCheckedCasePath(
  baseDir,
  relPath,
  { errorCode = "unsafe-option-path", allowDotConfig = false } = {},
) {
  if (!isRelativeSafePath(relPath, { allowDotConfig })) {
    throw new ParityRefusalError(
      errorCode,
      `path "${relPath ?? ""}" must be a relative path using only safe characters with no "." or ".." components`,
    );
  }
  if (typeof baseDir !== "string" || baseDir.length === 0) {
    throw new ParityRefusalError(errorCode, `missing run directory for path "${relPath}"`);
  }

  let baseReal;
  try {
    baseReal = realpathSync(baseDir);
  } catch (err) {
    throw new ParityRefusalError(
      errorCode,
      `run directory "${baseDir}" is unavailable: ${err?.message ?? String(err)}`,
    );
  }

  const segments = relPath.split("/");
  let cur = baseReal;
  for (const seg of segments) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
        break;
      }
      throw new ParityRefusalError(
        errorCode,
        `unable to inspect "${relPath}" below run directory: ${err?.message ?? String(err)}`,
      );
    }
    if (st.isSymbolicLink()) {
      throw new ParityRefusalError(
        errorCode,
        `path "${relPath}" traverses symbolic link "${seg}"`,
      );
    }
  }

  return join(baseReal, ...segments);
}

export function assertSocketInsideDir(sockPath, socketDir, errorCode = "invalid-rex-server") {
  if (typeof sockPath !== "string" || !isAbsolute(sockPath)) {
    throw new ParityRefusalError(errorCode, `socket path must be absolute: "${sockPath ?? ""}"`);
  }
  if (typeof socketDir !== "string" || socketDir.length === 0) {
    throw new ParityRefusalError(errorCode, "run socket directory is required");
  }

  let dirReal;
  try {
    dirReal = realpathSync(socketDir);
  } catch (err) {
    throw new ParityRefusalError(
      errorCode,
      `run socket directory "${socketDir}" is unavailable: ${err?.message ?? String(err)}`,
    );
  }

  const sockParent = dirname(sockPath);
  const sockBase = basename(sockPath);
  if (!sockBase || sockBase === "." || sockBase === "..") {
    throw new ParityRefusalError(errorCode, `invalid socket filename in "${sockPath}"`);
  }

  let parentReal;
  try {
    parentReal = realpathSync(sockParent);
  } catch {
    throw new ParityRefusalError(
      errorCode,
      `socket "${sockPath}" is outside run socket directory "${socketDir}"`,
    );
  }
  if (parentReal !== dirReal) {
    throw new ParityRefusalError(
      errorCode,
      `socket "${sockPath}" is outside run socket directory "${socketDir}"`,
    );
  }

  const fullSock = join(dirReal, sockBase);
  try {
    const st = lstatSync(fullSock);
    if (st.isSymbolicLink()) {
      throw new ParityRefusalError(errorCode, `socket "${sockPath}" must not be a symbolic link`);
    }
  } catch (err) {
    if (err instanceof ParityRefusalError) throw err;
    if (!err || err.code !== "ENOENT") {
      throw new ParityRefusalError(
        errorCode,
        `unable to inspect socket "${sockPath}": ${err?.message ?? String(err)}`,
      );
    }
  }

  return fullSock;
}
