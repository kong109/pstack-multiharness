import { LaneError } from "./errors.mjs";

/**
 * Copy and symlink configured project files on one machine.
 *
 * @param {import("./types.mjs").Io} _io
 * @param {{ from: string, to: string, copy: string[], symlink: string[] }} _opts
 * @returns {Promise<void>}
 */
export async function syncFiles(_io, _opts) {
  throw new LaneError("error", "not implemented");
}

/**
 * Transfer `remote_files` from this machine to a remote host worktree.
 *
 * @param {import("./types.mjs").Io} _local
 * @param {import("./types.mjs").Io} _hostIo
 * @param {{ from: string, to: string, seedDir: string, copy: string[], symlink: string[] }} _opts
 * @returns {Promise<void>}
 */
export async function sendFiles(_local, _hostIo, _opts) {
  throw new LaneError("error", "not implemented");
}
