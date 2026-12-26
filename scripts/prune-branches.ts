import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * `npm run git:prune` lists the local branches and worktrees that are safe to remove after a squash
 * merge; `-- --apply` removes them. Never `main`, the current branch or a branch with an open PR.
 */
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();

type Pull = { number: number; state: 'OPEN' | 'MERGED' | 'CLOSED'; headRefName: string; headRefOid: string };

function succeeds(...args: string[]): boolean {
  try {
    execFileSync('git', args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// So that branches GitHub deleted after a merge show as gone. Without a network the old refs stay.
if (git('remote').split('\n').includes('origin') && !succeeds('fetch', '--prune', 'origin')) {
  console.log('Could not fetch origin: comparing with what was last fetched.');
}
const base = succeeds('rev-parse', '--verify', 'origin/main') ? 'origin/main' : 'main';

/** Undefined when GitHub cannot be asked: no network, or no signed-in `gh`. */
function listPulls(): Pull[] | undefined {
  try {
    return JSON.parse(execFileSync(
      'gh', ['pr', 'list', '--state', 'all', '--limit', '1000', '--json', 'number,state,headRefName,headRefOid'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ));
  } catch {
    return undefined;
  }
}

const pulls = listPulls();
if (!pulls) console.log('GitHub is unreachable: deciding by gone upstream and patch equivalence only.');

/** False also when `head` is not in this repository: what cannot be verified is kept. */
const isContainedIn = (branch: string, head: string) => succeeds('merge-base', '--is-ancestor', branch, head);

type Verdict = { remove: boolean; reason: string };

/** A merge that resolved or added something itself; `git cherry` does not look at merges. */
const hasOwnMergeContent = (branch: string) => git('rev-list', '--merges', `${base}..${branch}`)
  .split('\n')
  .filter(Boolean)
  .some(merge => git('show', '--format=', '--diff-merges=cc', merge) !== '');

const current = git('branch', '--show-current');

function judge(name: string): Verdict {
  if (name === current) return { remove: false, reason: 'current branch' };
  const open = pulls?.find(pull => pull.headRefName === name && pull.state === 'OPEN');
  if (open) return { remove: false, reason: `PR #${open.number} is open` };
  const merged = pulls?.filter(pull => pull.headRefName === name && pull.state === 'MERGED') ?? [];
  const covering = merged.find(pull => isContainedIn(name, pull.headRefOid));
  if (covering) return { remove: true, reason: `PR #${covering.number} is merged` };
  const unique = git('cherry', base, name).split('\n').filter(line => line.startsWith('+'));
  if (unique.length === 0 && !hasOwnMergeContent(name)) return { remove: true, reason: 'no commits main lacks' };
  // With GitHub reachable, a gone upstream alone does not outweigh unique commits and no merged PR.
  if (!pulls && git('for-each-ref', '--format=%(upstream:track)', `refs/heads/${name}`) === '[gone]') {
    return { remove: true, reason: 'upstream is gone' };
  }
  if (merged.length > 0) return { remove: false, reason: `has commits that are not in merged PR #${merged[0].number}` };
  return { remove: false, reason: 'has commits main lacks and no merged PR' };
}

/** Every worktree, detached ones without a branch; git lists the primary checkout first. */
const worktrees = git('worktree', 'list', '--porcelain').split('\n\n').flatMap((block, index) => {
  const field = (key: string) => block.split('\n').find(line => line === key || line.startsWith(`${key} `))?.slice(key.length + 1);
  const branch = field('branch')?.replace('refs/heads/', '');
  const path = field('worktree');
  return path ? [{ path, branch, primary: index === 0, locked: field('locked') !== undefined }] : [];
});

/** Why a worktree must stay, which also keeps its branch. */
function blocker(worktree: (typeof worktrees)[number]): string | undefined {
  if (worktree.primary) return `checked out in the primary worktree ${worktree.path}`;
  if (worktree.locked) return `worktree ${worktree.path} is locked`;
  // Removing the outer one would delete the inner one's files, ignored by the outer or not.
  if (worktrees.some(other => other.path.startsWith(`${worktree.path}/`))) {
    return `worktree ${worktree.path} contains another worktree`;
  }
  if (existsSync(worktree.path) && git('-C', worktree.path, 'status', '--porcelain', '--untracked-files=normal')) {
    return `worktree ${worktree.path} has uncommitted changes`;
  }
}

const apply = process.argv.includes('--apply');

const names = git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');
for (const name of names) {
  if (name === 'main') continue;
  const { remove, reason } = judge(name);
  const worktree = worktrees.find(entry => entry.branch === name);
  const blocked = remove && worktree ? blocker(worktree) : undefined;
  if (!remove || blocked) {
    console.log(`Kept ${name}: ${blocked ?? reason}`);
    continue;
  }
  if (!apply) {
    if (worktree) console.log(`Would remove worktree ${worktree.path}: ${reason}`);
    console.log(`Would remove branch ${name}: ${reason}`);
    continue;
  }
  try {
    if (worktree) {
      git('worktree', 'remove', worktree.path);
      console.log(`Removed worktree ${worktree.path}: ${reason}`);
    }
    const tip = git('rev-parse', '--short', name);
    git('branch', '-D', name);
    console.log(`Removed branch ${name} (was ${tip}): ${reason}`);
  } catch (error) {
    // git's own message is already on stderr.
    console.log(`Could not remove ${name}: ${error instanceof Error ? error.message.split('\n')[0] : error}`);
    process.exitCode = 1;
  }
}
