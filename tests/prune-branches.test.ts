import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const tsx = path.resolve('node_modules/.bin/tsx');
const script = path.resolve('scripts/prune-branches.ts');

let root: string;
let repo: string;
let env: NodeJS.ProcessEnv;

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
}

function commit(file: string, content = file) {
  writeFileSync(path.join(repo, file), content);
  git('add', file);
  git('commit', '-m', `Add ${file}`);
}

/** A branch off main with one commit that main lacks; leaves main checked out. */
function branch(name: string) {
  git('switch', '-c', name, 'main');
  commit(`${name.replaceAll('/', '-')}.txt`);
  git('switch', 'main');
}

function addOrigin() {
  const origin = path.join(root, 'origin.git');
  git('init', '--bare', '-b', 'main', origin);
  git('remote', 'add', 'origin', origin);
  git('push', 'origin', 'main');
  return origin;
}

/** Replaces GitHub: `gh` prints these pull requests, or fails as it does with no network. */
function fakeGh(pulls: object[] | 'offline') {
  const gh = path.join(root, 'bin', 'gh');
  const body = pulls === 'offline' ? 'exit 1' : `cat <<'JSON'\n${JSON.stringify(pulls)}\nJSON`;
  writeFileSync(gh, `#!/bin/sh\n${body}\n`);
  chmodSync(gh, 0o755);
}

function pull(number: number, state: 'OPEN' | 'MERGED' | 'CLOSED', name: string) {
  return { number, state, headRefName: name, headRefOid: git('rev-parse', name) };
}

function prune(args: string[] = [], cwd = repo) {
  const result = spawnSync(tsx, [script, ...args], { cwd, env, encoding: 'utf8' });
  return { status: result.status, output: result.stdout + result.stderr };
}

const branches = () => git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'prune-'));
  repo = path.join(root, 'repo');
  for (const directory of [repo, path.join(root, 'bin')]) mkdirSync(directory);
  env = {
    ...process.env,
    PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  git('init', '-b', 'main');
  commit('readme.txt');
  fakeGh([]);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('prune local branches', () => {
  it('lists a branch with no commits main lacks, with the reason, and removes nothing', () => {
    git('branch', 'feat/done');

    const { status, output } = prune();

    expect(status).toBe(0);
    expect(output).toContain('feat/done: no commits main lacks');
    expect(branches()).toContain('feat/done');
  });

  it('deletes the listed branches with --apply and prints the commit that restores each', () => {
    git('branch', 'feat/done');
    const tip = git('rev-parse', '--short', 'feat/done');

    const { status, output } = prune(['--apply']);

    expect(status).toBe(0);
    expect(output).toContain(`Removed branch feat/done (was ${tip}): no commits main lacks`);
    expect(branches()).toEqual(['main']);
  });

  it('lists a squash-merged branch with the number of its merged PR', () => {
    branch('feat/squashed');
    fakeGh([pull(7, 'MERGED', 'feat/squashed')]);

    expect(prune().output).toContain('feat/squashed: PR #7 is merged');
  });

  it('keeps a merged branch that has commits added after what the PR merged', () => {
    branch('feat/reused');
    fakeGh([pull(7, 'MERGED', 'feat/reused')]);
    git('switch', 'feat/reused');
    commit('later.txt');
    git('switch', 'main');

    const { output } = prune(['--apply']);

    expect(branches()).toContain('feat/reused');
    expect(output).toContain('Kept feat/reused: has commits that are not in merged PR #7');
  });

  it('never removes main, the current branch or a branch with an open PR', () => {
    git('branch', 'feat/current');
    git('branch', 'feat/open');
    fakeGh([pull(8, 'OPEN', 'feat/open'), pull(7, 'MERGED', 'feat/open')]);
    git('switch', 'feat/current');

    const { status, output } = prune(['--apply']);

    expect(status).toBe(0);
    expect(branches()).toEqual(['feat/current', 'feat/open', 'main']);
    expect(output).toContain('Kept feat/current: current branch');
    expect(output).toContain('Kept feat/open: PR #8 is open');
  });

  it('removes a clean worktree first, then its branch', () => {
    const worktree = path.join(root, 'done');
    git('worktree', 'add', '-b', 'feat/done', worktree);

    expect(prune().output).toContain(`Would remove worktree ${realpathSync(worktree)}: no commits main lacks`);
    expect(existsSync(worktree)).toBe(true);
    const { status, output } = prune(['--apply']);

    expect(status).toBe(0);
    expect(existsSync(worktree)).toBe(false);
    expect(branches()).toEqual(['main']);
    expect(output.indexOf('Removed worktree')).toBeLessThan(output.indexOf('Removed branch'));
  });

  it('skips a worktree with uncommitted changes, with its branch, and says why', () => {
    const worktree = path.join(root, 'dirty');
    git('worktree', 'add', '-b', 'feat/dirty', worktree);
    writeFileSync(path.join(worktree, 'notes.txt'), 'unsaved');
    git('branch', 'feat/done');

    const { status, output } = prune(['--apply']);

    expect(status).toBe(0);
    expect(output).toContain(`Kept feat/dirty: worktree ${realpathSync(worktree)} has uncommitted changes`);
    expect(existsSync(path.join(worktree, 'notes.txt'))).toBe(true);
    expect(branches()).toEqual(['feat/dirty', 'main']);
  });

  it('without GitHub, says so and removes by gone upstream and patch equivalence', () => {
    addOrigin();
    branch('feat/gone');
    git('push', '-u', 'origin', 'feat/gone');
    git('push', 'origin', '--delete', 'feat/gone');
    branch('feat/unpushed');
    git('branch', 'feat/done');
    fakeGh('offline');

    const { status, output } = prune(['--apply']);

    expect(status).toBe(0);
    expect(output).toContain('GitHub is unreachable');
    expect(output).toContain('feat/gone');
    expect(output).toContain('upstream is gone');
    expect(branches()).toEqual(['feat/unpushed', 'main']);
  });

  it('with GitHub, keeps a gone-upstream branch that has unique commits and no merged PR', () => {
    addOrigin();
    branch('feat/abandoned');
    git('push', '-u', 'origin', 'feat/abandoned');
    git('push', 'origin', '--delete', 'feat/abandoned');
    fakeGh([pull(9, 'CLOSED', 'feat/abandoned')]);

    prune(['--apply']);

    expect(branches()).toContain('feat/abandoned');
  });

  it('compares with main on origin, fetched first, when local main is behind', () => {
    const origin = addOrigin();
    branch('feat/landed');
    // Lands on origin's main from another clone, as a squash merge of one commit would.
    const other = path.join(root, 'other');
    git('clone', origin, other);
    git('-C', other, 'fetch', repo, 'feat/landed');
    git('-C', other, 'cherry-pick', 'FETCH_HEAD');
    git('-C', other, 'push', 'origin', 'main');

    expect(prune().output).toContain('feat/landed: no commits main lacks');
  });

  it('keeps a worktree that has another worktree inside it', () => {
    writeFileSync(path.join(repo, '.git/info/exclude'), 'nested/\n');
    const outer = path.join(root, 'outer');
    git('worktree', 'add', '-b', 'feat/outer', outer);
    const inner = path.join(outer, 'nested');
    git('worktree', 'add', '-b', 'feat/inner', inner);
    writeFileSync(path.join(inner, 'notes.txt'), 'unsaved');

    const { output } = prune(['--apply']);

    expect(existsSync(path.join(inner, 'notes.txt'))).toBe(true);
    expect(output).toContain(`Kept feat/outer: worktree ${realpathSync(outer)} contains another worktree`);
  });

  it('keeps a branch whose only unique content is in a merge commit', () => {
    branch('feat/side');
    git('switch', '-c', 'feat/merge', 'main');
    commit('own.txt');
    git('switch', 'main');
    git('merge', '--ff-only', 'feat/merge');
    git('switch', '-c', 'feat/resolved', 'main~1');
    git('merge', '--no-commit', '--no-ff', 'main');
    commit('only-in-merge.txt');
    git('switch', 'main');

    prune(['--apply']);

    expect(branches()).toContain('feat/resolved');
  });

  it('reports a branch git refuses to delete and carries on', () => {
    git('branch', 'feat/a-busy');
    git('branch', 'feat/b-done');
    const worktree = path.join(root, 'busy');
    git('worktree', 'add', worktree, 'feat/a-busy');
    // Stopped mid-rebase: the worktree is detached, yet git still counts the branch as in use.
    spawnSync('git', ['rebase', '--root', '--no-ff', '--exec', 'false'], { cwd: worktree, env });

    const { status, output } = prune(['--apply']);

    expect(status).toBe(1);
    expect(output).toContain('Could not remove feat/a-busy');
    expect(branches()).not.toContain('feat/b-done');
  });

  it('says so when origin cannot be fetched', () => {
    git('remote', 'add', 'origin', path.join(root, 'missing.git'));

    expect(prune().output).toContain('Could not fetch origin');
  });
});
