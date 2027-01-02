// The shell runs this as a double-quoted Node command on Bash and PowerShell.
// Keep single quotes throughout the installer.
// prettier-ignore
function installLaneMap() {
  const fs = require('node:fs');
  const { join, dirname } = require('node:path');
  const { execFileSync } = require('node:child_process');
  const root = fs.realpathSync(process.env.LANE_WORKTREE_PATH);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
  const file = '.pstack/models.md';
  const target = join(root, file);
  const text = Buffer.from(process.argv[1], 'base64').toString('utf8');
  if (fs.realpathSync(git('rev-parse', '--show-toplevel')) !== root || git('ls-files', '--', file)) {
    throw new Error('Expected a new worktree with an untracked model map');
  }
  const dir = dirname(target);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  if (!fs.lstatSync(dir).isDirectory() || fs.lstatSync(target, { throwIfNoEntry: false })) {
    throw new Error('Refusing to overwrite an existing map or follow a .pstack symlink');
  }
  const ignored = () => git('check-ignore', '--', file);
  try {
    ignored();
  } catch (error) {
    if (error.status !== 1) throw error;
    const exclude = git('rev-parse', '--path-format=absolute', '--git-path', 'info/exclude');
    fs.mkdirSync(dirname(exclude), { recursive: true });
    const nl = String.fromCharCode(10);
    fs.appendFileSync(exclude, [ '', '/' + file, '/' + file + '.bak', '' ].join(nl));
    ignored();
  }
  fs.writeFileSync(target, text, { flag: 'wx', mode: 0o600 });
  if (fs.readFileSync(target, 'utf8') !== text) throw new Error('Could not verify the inherited map');
  const marker = join(git('rev-parse', '--absolute-git-dir'), 'pstack-map.sha256');
  fs.writeFileSync(marker, require('node:crypto').createHash('sha256').update(text).digest('hex'), { flag: 'wx' });

  if (!process.argv[2]) return;
  try {
    const pointer = JSON.parse(Buffer.from(process.argv[2], 'base64').toString('utf8'));
    pointer.agentId = pointer.agentId || process.env.LANE_HANDLE;
    if (!pointer.agentId || pointer.agentId === pointer.parentId) return;
    // Another host keeps its runs in its own folder.
    if (pointer.runsDir && !fs.existsSync(pointer.runsDir)) delete pointer.runsDir;
    const path = '.pstack/run.json';
    const leaves = '.pstack/leaves';
    if (git('ls-files', '--', path, leaves)) return;
    const exclude = git('rev-parse', '--path-format=absolute', '--git-path', 'info/exclude');
    const nl = String.fromCharCode(10);
    const existing = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8').split(nl) : [];
    const add = ['/' + path, '/' + leaves + '/'].filter(line => !existing.includes(line));
    if (add.length) {
      fs.mkdirSync(dirname(exclude), { recursive: true });
      fs.appendFileSync(exclude, ['', ...add, ''].join(nl));
    }
    git('check-ignore', '--', path);
    git('check-ignore', '--', leaves + '/probe.sqlite');
    fs.writeFileSync(join(root, path), JSON.stringify(pointer) + nl, { flag: 'wx', mode: 0o600 });
  } catch {
    // An unavailable ledger cannot prevent the lane from opening.
  }
}

installLaneMap();
