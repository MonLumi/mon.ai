// Git plan steps (action: git), run by lib/actions.js only after the user clicks Run on that step.
// Two kinds:
//  - file edits: params { repo, file, kind: edit | create | delete }, the change in step.content as a unified
//    diff (create may also be the whole file). Applied by mon.ai itself: all hunks or nothing, keeping the
//    file's line endings, BOM and final newline.
//  - git commands: params { repo, command: [...] }, from a short allowlist (no force, no history rewrite,
//    no push to main / master / develop / release/*).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as git from './git.js';

const exec = promisify(execFile);
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
const GIT_TIMEOUT_MS = 5 * 60_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const PROTECTED = /^(main|master|develop|release\/.+|HEAD)$/i;
const BRANCH = /^(?!-)(?!.*\.\.)[\w.\/-]{1,120}$/;

export const isEdit = (s) => s?.action === 'git' && !!s.params?.file;

// ---------- repo and file ----------
/** The repo a step acts on: an absolute path inside the repo roots, or the name of a scanned repo. */
export function repoOf(s) {
  const r = String(s.params?.repo || s.target || '').trim();
  if (!r) throw new Error('The step has no repo (params.repo)');
  if (path.isAbsolute(r)) return git.repoAt(r);
  const hits = (git.list().repos || []).filter((x) => x.name.toLowerCase() === r.toLowerCase());
  if (hits.length === 1) return git.repoAt(hits[0].path);
  throw new Error(hits.length ? `Several repos are called "${r}": give the full path` : `No repo "${r}" under the repo roots`);
}

function fileOf(repo, s) {
  const rel = String(s.params?.file || '').replace(/^[ab]\//, '').trim();
  if (!rel || path.isAbsolute(rel)) throw new Error('params.file must be a path relative to the repo');
  const abs = path.resolve(repo, rel);
  if (!abs.toLowerCase().startsWith(repo.toLowerCase() + path.sep)) throw new Error(`${rel} is outside the repo`);
  if (abs.toLowerCase().split(path.sep).includes('.git')) throw new Error('Files under .git are never changed');
  return { abs, rel: path.relative(repo, abs).split(path.sep).join('/') };
}

const kindOf = (s) => (['create', 'delete'].includes(s.params?.kind) ? s.params.kind : 'edit');

// ---------- unified diff ----------
/** Hunks of a one-file unified diff: [{ start, lines: [{ op: ' ' | '-' | '+', text }] }]. */
export function parseDiff(text) {
  const src = String(text || '').replace(/^```\w*\n|\n?```\s*$/g, '');
  const hunks = [];
  let cur = null;
  let headers = 0;
  const all = src.split('\n').map((l) => l.replace(/\r$/, ''));
  for (let i = 0; i < all.length; i++) {
    const line = all[i];
    const h = line.match(/^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/);
    if (h) { cur = { start: Number(h[1]), lines: [] }; hunks.push(cur); continue; }
    // a file header is "--- x" followed by "+++ y" (a removed "-- comment" line is not)
    if (/^--- /.test(line) && /^\+\+\+ /.test(all[i + 1] || '')) { if (++headers > 1) throw new Error('The diff changes more than one file: use one step per file'); cur = null; i++; continue; }
    if (/^(diff --git |index [0-9a-f]+\.\.)/.test(line)) { cur = null; continue; }
    if (!cur) continue;
    if (line.startsWith('\\')) continue; // "\ No newline at end of file"
    const op = line[0];
    if (op === '+' || op === '-' || op === ' ') cur.lines.push({ op, text: line.slice(1) });
    else if (line === '') cur.lines.push({ op: ' ', text: '' }); // context line whose leading space was lost
    else throw new Error(`Not a diff line: ${line.slice(0, 80)}`);
  }
  for (const hk of hunks) while (hk.lines.length && hk.lines.at(-1).op === ' ' && hk.lines.at(-1).text === '') hk.lines.pop();
  if (!hunks.length || hunks.every((hk) => !hk.lines.some((l) => l.op !== ' '))) throw new Error('The step has no diff hunks (@@ … @@) that change anything');
  return hunks;
}

/** Applies hunks to lines in memory. Context must match (trailing spaces, then all whitespace, are forgiven). */
export function applyHunks(lines, hunks) {
  const out = [...lines];
  let shift = 0;
  let floor = 0;
  hunks.forEach((hk, n) => {
    const old = hk.lines.filter((l) => l.op !== '+').map((l) => l.text);
    const hint = Math.max(0, hk.start - 1 + shift);
    let at = -1;
    if (!old.length) at = Math.min(hint, out.length);
    for (const norm of [(x) => x, (x) => x.trimEnd(), (x) => x.replace(/\s+/g, '')]) {
      if (at >= 0) break;
      const want = old.map(norm);
      const hits = [];
      for (let i = floor; i + want.length <= out.length; i++) {
        if (want.every((w, k) => norm(out[i + k]) === w)) hits.push(i);
      }
      if (hits.length) at = hits.reduce((a, b) => (Math.abs(b - hint) < Math.abs(a - hint) ? b : a));
    }
    if (at < 0) {
      const first = old.find((x) => x.trim()) || '';
      throw new Error(`Hunk ${n + 1} does not match the file (changed since the plan was made?). It expects around line ${hk.start}: "${first.trim().slice(0, 100)}"`);
    }
    // context lines keep the file's own text; only - and + lines change
    const repl = [];
    let k = 0;
    for (const l of hk.lines) {
      if (l.op === '+') repl.push(l.text);
      else { if (l.op === ' ') repl.push(out[at + k]); k++; }
    }
    out.splice(at, old.length, ...repl);
    shift += repl.length - old.length;
    floor = at + repl.length;
  });
  return out;
}

function readText(abs) {
  const buf = fs.readFileSync(abs);
  if (buf.length > MAX_FILE_BYTES) throw new Error('The file is over 2 MB: edit it yourself');
  if (buf.includes(0)) throw new Error('Binary file: edit it yourself');
  let text = buf.toString('utf8');
  const bom = text.startsWith('﻿');
  if (bom) text = text.slice(1);
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  const finalNl = /\r?\n$/.test(text);
  const lines = text.split(/\r?\n/);
  if (finalNl) lines.pop();
  return { lines, bom, eol, finalNl };
}
const joinText = ({ lines, bom, eol, finalNl }) => `${bom ? '﻿' : ''}${lines.join(eol)}${finalNl && lines.length ? eol : ''}`;

// ---------- git commands ----------
const flagsOk = (args, allowed) => args.filter((a) => a.startsWith('-')).every((a) => allowed.includes(a));
const branchOk = (b) => { if (!BRANCH.test(b)) throw new Error(`"${b}" is not a branch name mon.ai will use`); return b; };

/** Throws unless mon.ai may run this git command. Returns the args to run. */
export function checkCommand(cmd) {
  if (!Array.isArray(cmd) || !cmd.length || !cmd.every((a) => typeof a === 'string')) throw new Error('The step has no git command (params.command) or file (params.file)');
  let args = cmd[0] === 'git' ? cmd.slice(1) : [...cmd];
  const [sub, ...rest] = args;
  const pos = rest.filter((a) => !a.startsWith('-'));
  const no = (why) => { throw new Error(`"git ${args.join(' ')}" is not run by mon.ai (${why}): run it yourself, then mark the step done`); };
  if (!sub || sub.startsWith('-')) no('options before the command');
  switch (sub) {
    case 'switch':
      if (!flagsOk(rest, ['-c', '--create'])) no('only -c is allowed');
      if (!pos.length || pos.length > 2) no('give the branch (and optionally where it starts)');
      pos.forEach(branchOk);
      break;
    case 'checkout':
      if (!flagsOk(rest, ['-b'])) no('only -b is allowed');
      if (rest.includes('--') || !pos.length || pos.length > (rest.includes('-b') ? 2 : 1)) no('switching branches only, never restoring files');
      pos.forEach(branchOk);
      break;
    case 'add':
      if (!flagsOk(rest, ['--'])) no('name the files, no options');
      if (!pos.length || pos.some((p) => /^(\.|\*|:\/?)$/.test(p) || path.isAbsolute(p) || p.includes('..'))) no('name each file inside the repo');
      break;
    case 'commit': {
      const ok = ['-m', '--message', '-a', '--all', '-am'];
      if (!flagsOk(rest, ok)) no('only -m and -a are allowed');
      const mi = rest.findIndex((a) => ['-m', '--message', '-am'].includes(a));
      if (mi < 0 || !rest[mi + 1] || rest.filter((a) => !a.startsWith('-')).length !== 1) no('give one message with -m');
      // -a would also commit the user's own uncommitted work: commit only what is staged (the plan's files are staged first)
      args = ['commit', '-m', rest[mi + 1]];
      break;
    }
    case 'push':
      if (!flagsOk(rest, ['-u', '--set-upstream'])) no('no force, delete, tags or mirror');
      if (pos.length > 2) no('one remote and one branch');
      if (pos[1] && (pos[1].includes(':') || pos[1].startsWith('+'))) no('no refspecs');
      if (pos[1] && PROTECTED.test(branchOk(pos[1]))) no(`never pushes to ${pos[1]}: raise a pull request`);
      break;
    case 'pull':
      if (!flagsOk(rest, ['--ff-only'])) no('fast-forward only');
      if (pos.length) no('pulls the current branch only');
      args = ['pull', '--ff-only', '--no-rebase'];
      break;
    case 'fetch':
      if (!flagsOk(rest, ['--prune', '--all'])) no('only --prune / --all');
      break;
    default:
      no(`only switch, checkout, add, commit, push, pull and fetch are run`);
  }
  return args;
}

async function run(repo, args) {
  try {
    const r = await exec('git', ['-C', repo, ...args], { maxBuffer: 10 * 1024 * 1024, windowsHide: true, env: GIT_ENV, timeout: GIT_TIMEOUT_MS });
    return `${r.stdout}${r.stderr}`.trim();
  } catch (e) {
    throw new Error(`${e.stderr || ''}${e.stdout || ''}`.trim().split('\n').slice(-8).join('\n') || e.message);
  }
}
const currentBranch = async (repo) => (await run(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();

// ---------- what the plan card shows / checks before Run ----------
/** The step as one line for the card, the confirm dialog and the audit log. Throws if mon.ai won't run it. */
export function describe(s) {
  const repo = repoOf(s);
  if (isEdit(s)) {
    const { rel } = fileOf(repo, s);
    const kind = kindOf(s);
    if (kind === 'edit') parseDiff(s.content);
    else if (kind === 'create' && !String(s.content || '').length) throw new Error('A new file needs its content');
    return `${kind === 'create' ? 'Create' : kind === 'delete' ? 'Delete' : 'Edit'} ${rel}  (in ${repo})`;
  }
  return `git -C ${repo} ${checkCommand(s.params?.command).map((a) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`)).join(' ')}`;
}

// ---------- running ----------
/**
 * Run one git step. `plan` and `doneSteps` (indexes of finished steps) say which files this plan already
 * changed: those may be dirty, and a commit stages exactly them.
 */
export async function runStep(s, { plan, doneSteps }) {
  const repo = repoOf(s);
  const planFiles = plan.steps.filter((x, i) => doneSteps.has(i) && isEdit(x)).filter((x) => { try { return repoOf(x) === repo; } catch { return false; } }).map((x) => fileOf(repo, x).rel);
  let out;
  if (isEdit(s)) out = await editFile(repo, s, planFiles);
  else {
    const args = checkCommand(s.params?.command);
    if (args[0] === 'push') {
      const branch = args.slice(1).filter((a) => !a.startsWith('-'))[1] || await currentBranch(repo);
      if (PROTECTED.test(branch)) throw new Error(`mon.ai never pushes to ${branch}: switch to a branch first, or push it yourself`);
    }
    if (args[0] === 'commit' && planFiles.length) await run(repo, ['add', '--', ...new Set(planFiles)]);
    out = await run(repo, args);
    if (args[0] === 'commit') out += `\n\n${(await run(repo, ['show', '--stat', '--format=%h %s', 'HEAD'])).trim()}`;
  }
  git.refreshRepo(repo).catch(() => {});
  return out || '(no output)';
}

async function editFile(repo, s, planFiles) {
  const { abs, rel } = fileOf(repo, s);
  const kind = kindOf(s);
  const exists = fs.existsSync(abs);
  // never mix the change into the user's own uncommitted work on that file
  const dirty = (await run(repo, ['status', '--porcelain', '--', rel])).trim();
  if (dirty && !planFiles.includes(rel)) throw new Error(`${rel} has uncommitted changes of yours. Commit or stash them first, then Retry.`);

  if (kind === 'delete') {
    if (!exists) throw new Error(`${rel} does not exist`);
    fs.unlinkSync(abs);
    return `Deleted ${rel}. Undo: git -C "${repo}" restore -- "${rel}"`;
  }
  if (kind === 'create') {
    if (exists) throw new Error(`${rel} already exists: plan an edit instead`);
    const text = String(s.content || '');
    const body = /^@@ /m.test(text) ? applyHunks([], parseDiff(text)).join('\n') + '\n' : text.replace(/^```\w*\n|\n?```\s*$/g, '');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
    return `Created ${rel} (${body.split('\n').length - 1} lines). Undo: delete the file`;
  }
  if (!exists) throw new Error(`${rel} does not exist`);
  const file = readText(abs);
  const hunks = parseDiff(s.content);
  const lines = applyHunks(file.lines, hunks);
  fs.writeFileSync(abs, joinText({ ...file, lines }));
  const stat = (await run(repo, ['diff', '--stat', '--', rel])).trim();
  return `${stat || `Edited ${rel}`}\nUndo: git -C "${repo}" restore -- "${rel}"`;
}
