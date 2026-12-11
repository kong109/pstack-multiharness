/**
 * How a library or a command refuses. `kind` says why.
 * @typedef {"error" | "waiting" | "ambiguous" | "notFound" | "stalled" | "gone" | "unknownStatus" | "timeout"} ErrorKind
 */

/**
 * One lane. Stored as `lane.json` in the worktree's own git directory, so it is never tracked and is deleted with the worktree.
 * @typedef {object} Lane
 * @property {string} handle
 * @property {string} project
 * @property {string} host
 * @property {"rex" | "tuios" | "herdr" | "tmux"} mux
 * @property {string} worktree
 * @property {string} branch
 * @property {string} base
 * @property {string | null} agent
 * @property {string | null} session
 * @property {{ at: string, prompted: boolean } | null} launch
 * @property {string | null} epoch
 * @property {string[]} extraWindows
 * @property {"window" | "session"} mode
 * @property {string | null} target
 * @property {string | null} parentSession
 * @property {boolean} headless
 * @property {{ stage: "hydrating" | "conflicted" | "merged" | "pulled", head: string, local: string, createdBranch: boolean, createdOnOrigin: boolean } | null} homecoming
 * @property {string} createdAt
 */

/**
 * A worktree a command acts on, with or without a Lane record. `findTarget` returns it.
 * @typedef {object} Target
 * @property {Lane | null} lane
 * @property {string} worktree
 * @property {string | null} branch
 * @property {string} host
 */

/**
 * How `removeLane` takes a lane or a worktree down. Every caller but the clean-up pass runs its own checks first and passes `checked: true`.
 * @typedef {object} RemoveOpts
 * @property {boolean} hooks
 * @property {boolean} keepBranch
 * @property {boolean} checked
 * @property {boolean} [squashMerged]
 * @property {string | null} [mergedPrHead]
 * @property {string | null} [base]
 * @property {string | null} [mainBranch]
 * @property {boolean} [allowUnmerged] Explicit authorization to delete unpublished work on a host.
 * @property {boolean} [forget]
 */

/**
 * What `merge` or `remote pull` does with the local copy `comeHome` made: merge it, or make it the lane's new home.
 * @typedef {(worktree: string) => Promise<"landed" | "conflicted">} Landing
 */

/**
 * One entry of the hosts table in the user's config. Local only, never committed.
 * @typedef {object} Host
 * @property {"macos" | "linux" | "windows"} os
 * @property {string} projects
 * @property {string} [rex]
 * @property {string} [tuios]
 * @property {string} [herdr]
 */

/**
 * The user config and the project config, merged and normalized by `loadConfig`.
 * @typedef {object} Config
 * @property {{ file: string, dir: string, relDir: string } | null} location
 * @property {string | null} main_branch
 * @property {string | null} base_branch
 * @property {string | null} worktree_dir
 * @property {"full" | "basename"} worktree_naming
 * @property {string | null} worktree_prefix
 * @property {SessionLayout} layout
 * @property {string} agent
 * @property {Record<string, AgentEntry>} agents
 * @property {Hooks} hooks
 * @property {FileLists} files
 * @property {FileLists} remote_files
 * @property {"merge" | "rebase" | "squash" | null} merge_strategy
 * @property {boolean} merge_keep
 * @property {boolean} confirm_unmerged_removal
 * @property {{ command: string | null, model: string | null, system_prompt: string | null, background: boolean } | null} auto_name
 * @property {boolean} nerdfont
 * @property {{ working: string, waiting: string, done: string }} status_icons
 * @property {string | null} placement
 * @property {Record<string, Host>} hosts
 * @property {{ min_age_secs: number }} cleanup
 * @property {{ author: string | null, reviewer: string | null }} github
 * @property {{ repo: string | null }} parity
 */

/**
 * One pane of the config's layout, as `config.mjs` normalizes it.
 * @typedef {object} PaneSpec
 * @property {string | null} name
 * @property {string | null} command
 * @property {boolean} focus
 * @property {boolean} zoom
 * @property {"horizontal" | "vertical" | null} split
 * @property {number | null} size
 * @property {number | null} percentage
 * @property {number | null} target
 */

/**
 * The session part of the config.
 * @typedef {object} SessionLayout
 * @property {Array<{ name: string | null, panes: PaneSpec[] }>} windows
 * @property {boolean} fromWindowsKey
 * @property {"window" | "session"} mode
 * @property {"after_current" | "rightmost"} windowPlacement
 * @property {"none" | "source_tab"} sessionGrouping
 * @property {string} windowPrefix
 * @property {string | null} defaultSession
 * @property {boolean} promptFileOnly
 */

/**
 * One entry of `agents`.
 * @typedef {object} AgentEntry
 * @property {string} command
 * @property {string | null} type
 * @property {string[]} args
 * @property {Record<string, string | { from_env: string }>} env
 */

/**
 * Configured lifecycle hooks.
 * @typedef {object} Hooks
 * @property {string[] | null} shell
 * @property {string[]} post_create
 * @property {string[]} pre_merge
 * @property {string[]} pre_remove
 */

/**
 * File copy and symlink lists.
 * @typedef {object} FileLists
 * @property {string[]} copy
 * @property {string[]} symlink
 */

/**
 * Values passed to lifecycle hooks.
 * @typedef {
 *   | { kind: "post_create", handle: string, worktreePath: string, projectRoot: string, configDir: string }
 *   | { kind: "pre_merge", handle: string, branchName: string, targetBranch: string, worktreePath: string, projectRoot: string }
 *   | { kind: "pre_remove", handle: string, worktreePath: string, projectRoot: string }
 * } HookVars
 */

/**
 * Agent state reported by a multiplexer driver.
 * @typedef {"idle" | "working" | "blocked" | "done" | "error" | "unknown"} DriverState
 */

/**
 * What a driver sees in one pane, at one read.
 * @typedef {object} AgentObservation
 * @property {DriverState} state
 * @property {string | null} changedAt
 * @property {string | null} activeAt
 * @property {string} now
 * @property {string} [title]
 * @property {string} [app]
 */

/**
 * The fence `send` leaves in `sent.json` beside `lane.json`.
 * @typedef {object} SentTurn
 * @property {string} at
 * @property {DriverState | null} state
 * @property {string | null} changedAt
 */

/**
 * One pane, as a driver receives it.
 * @typedef {object} Pane
 * @property {string} [run]
 * @property {string[]} [argv]
 * @property {Record<string, string>} [env]
 * @property {boolean} [agent]
 * @property {string} [name]
 * @property {boolean} [focus]
 * @property {boolean} [zoom]
 * @property {"horizontal" | "vertical"} [split]
 * @property {number} [size]
 * @property {number} [percentage]
 * @property {number} [target]
 */

/**
 * One window of a session.
 * @typedef {object} Window
 * @property {string} [name]
 * @property {Pane[]} panes
 */

/**
 * Options passed to `driver.open`.
 * @typedef {object} OpenOpts
 * @property {string} name
 * @property {string} cwd
 * @property {Record<string, string>} [env]
 * @property {Window[]} windows
 * @property {"window" | "session"} mode
 * @property {"current" | "last"} [after]
 * @property {{ project: string }} [group]
 * @property {string | null} [parentSession]
 * @property {boolean} focus
 */

/**
 * How one agent CLI starts. `resolveAgent` returns it.
 * @typedef {object} AgentLaunch
 * @property {string} agent
 * @property {string | null} kind
 * @property {string[]} argv
 * @property {Record<string, string>} env
 * @property {string[] | null} prompt
 * @property {"type" | "paste"} input
 * @property {boolean} bangDelay
 * @property {string[] | null} nameCommand
 */

/**
 * What each multiplexer driver provides.
 * @typedef {object} LaneDriver
 * @property {"rex" | "tuios" | "herdr" | "tmux"} id
 * @property {(host: string | null) => Promise<boolean>} available
 * @property {(host: string | null, argv: string[], opts: { cwd?: string, env?: Record<string, string>, timeoutMs?: number }) => Promise<{ code: number, stdout: string, stderr: string }>} exec
 * @property {(host: string | null, localPath: string, hostPath: string) => Promise<void>} put
 * @property {(host: string | null, name: string) => Promise<string | null>} find
 * @property {(host: string | null) => Promise<string | null>} epoch
 * @property {(host: string | null, opts: OpenOpts) => Promise<string>} open
 * @property {(session: string, text: string, opts: { submit: boolean, paste: boolean }) => Promise<void>} send
 * @property {(session: string, keys: string[]) => Promise<void>} keys
 * @property {(session: string, opts: { lines?: number }) => Promise<string>} capture
 * @property {(session: string) => Promise<AgentObservation | null>} status
 * @property {(sessions: string[]) => Promise<Map<string, AgentObservation | null>>} [statusMany]
 * @property {(session: string, onChange: (seen: AgentObservation | null) => void, signal: AbortSignal) => Promise<void>} watch
 * @property {(session: string) => Promise<boolean>} alive
 * @property {(kind: string) => boolean} reportsState
 * @property {(session: string, name: string) => Promise<void>} rename
 * @property {(session: string) => Promise<void>} focus
 * @property {(session: string) => Promise<void>} close
 * @property {(session: string) => Promise<boolean>} isCurrent
 * @property {(session: string, pane: Pane & { cwd: string }) => Promise<string>} split
 * @property {(host: string | null, nativeId: string) => Promise<string | null>} adopt
 */

/**
 * Where a lane is, stored under `pointers/` in the state directory.
 * @typedef {object} Pointer
 * @property {string} handle
 * @property {string} project
 * @property {string} host
 * @property {Lane["mux"]} mux
 * @property {string} worktree
 * @property {true} [forgotten]
 */

/**
 * One machine, already bound: the only way a library runs a command or touches a file.
 * @typedef {object} Io
 * @property {"macos" | "linux" | "windows"} os
 * @property {(argv: string[], opts?: { cwd?: string, env?: Record<string, string>, timeoutMs?: number }) => Promise<{ code: number, stdout: string, stderr: string }>} exec
 * @property {(localPath: string, hostPath: string) => Promise<void>} put
 * @property {(hostPath: string) => Promise<string | null>} read
 * @property {(text: string) => string[]} shellArgv
 */

/**
 * What a command receives. Takes nothing from globals so tests can pass their own.
 * @typedef {object} Context
 * @property {string} cwd
 * @property {Record<string, string>} env
 * @property {string} home
 * @property {{ config: string, state: string }} dirs
 * @property {{ write(text: string): void }} stdout
 * @property {{ write(text: string): void }} stderr
 * @property {() => Date} now
 * @property {(opts?: { cwd?: string, projectFile?: string, agent?: string, layout?: string }) => Promise<Config>} config
 * @property {(mux: Lane["mux"]) => Promise<LaneDriver>} driverFor
 * @property {Io} local
 * @property {(host: string, mux: Lane["mux"]) => Promise<Io>} ioFor
 * @property {(host: string, mux: Lane["mux"]) => Promise<string | null>} hostName
 * @property {string[]} self
 */

/**
 * One file under `commands/` exports one of these as `command`.
 * @typedef {object} Command
 * @property {string} name
 * @property {string[]} aliases
 * @property {string} summary
 * @property {boolean} [hidden]
 * @property {boolean} [stub]
 * @property {Array<{ long: string, short?: string, value?: string, optionalValue?: boolean | "space", repeat?: boolean, summary: string }>} flags
 * @property {Array<{ name: string, required?: boolean, variadic?: boolean }>} positionals
 * @property {Command[]} [subcommands]
 * @property {(context: Context, args: Record<string, unknown>) => Promise<number>} [run]
 */

/**
 * One file under `tools/lane-parity/cases/` exports an array of these as `cases`.
 * @typedef {object} ParityCase
 * @property {string} name
 * @property {string} command
 * @property {string[][]} setup
 * @property {string[]} argv
 * @property {Array<"exit" | "stdout" | "json" | "worktrees" | "branches" | "files" | "session">} compare
 * @property {string} [expectedDifference]
 */

/**
 * Pull request metadata returned by `github.mjs`.
 * @typedef {object} Pr
 * @property {number} number
 * @property {"open" | "merged" | "closed"} state
 * @property {string} branch
 * @property {string} head
 * @property {string | null} mergeCommit
 * @property {boolean} fork
 * @property {string} base gh `baseRefName`, the branch the pull request targets
 * @property {boolean} draft gh `isDraft`
 * @property {string | null} headOwner gh `headRepositoryOwner.login`; null when GitHub no longer has the head repository
 * @property {string} title
 * @property {string | null} author gh `author.login`; null when GitHub reports no author
 */

export {};
