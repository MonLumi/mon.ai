// Azure DevOps pull-request plan steps (action: ado_update with source + target), run by lib/actions.js
// only after the user clicks Run. Other ado_update steps (work items...) are still done by hand.
// params: { repo: <local repo path> | <ADO repo name>, org?, project?, source, target?, title?, reviewers?, workItems?, draft? }
// content: the PR description.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import * as azure from './azure.js';
import * as git from './git.js';

export const isPullRequest = (s) => s?.action === 'ado_update' && !!(s.params?.source || s.params?.sourceBranch) && !s.params?.pullRequest;

const BRANCH = /^(?!-)(?!.*\.\.)[\w.\/-]{1,200}$/;

/** { host org, project, repo } from an Azure Repos remote URL, or null. */
export function parseRemote(url) {
  const u = String(url || '').trim();
  let m = u.match(/^https:\/\/(?:[^@/]+@)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/?#]+)/i);
  if (m) return { org: m[1], project: decodeURIComponent(m[2]), repo: decodeURIComponent(m[3]) };
  m = u.match(/^https:\/\/(?:[^@/]+@)?([^./]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\/([^/?#]+)/i);
  if (m) return { org: m[1], project: decodeURIComponent(m[2]), repo: decodeURIComponent(m[3]) };
  m = u.match(/^(?:ssh:\/\/)?git@(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com):v3\/([^/]+)\/([^/]+)\/([^/?#]+)/i);
  if (m) return { org: m[1], project: decodeURIComponent(m[2]), repo: decodeURIComponent(m[3]) };
  return null;
}

const adoOrgName = (orgUrl) => {
  const m = String(orgUrl || '').match(/dev\.azure\.com\/([^/]+)|\/\/([^./]+)\.visualstudio\.com/i);
  return (m?.[1] || m?.[2] || '').toLowerCase();
};

/** The mon.ai profile whose ADO organization is `adoOrg` (the name in the URL). */
function profileForAdoOrg(adoOrg) {
  const hits = azure.profiles().filter((p) => adoOrgName(p.ado?.orgUrl) === adoOrg.toLowerCase());
  if (!hits.length) throw new Error(`No client in Settings > Azure has the ADO organization "${adoOrg}"`);
  return hits[0];
}

/** Where the PR goes: profile, project, repo name, and the parameters of the PR. */
export function target(s, plan = {}) {
  const p = s.params || {};
  const source = String(p.source || p.sourceBranch || '').replace(/^refs\/heads\//, '');
  const tgt = p.target || p.targetBranch ? String(p.target || p.targetBranch).replace(/^refs\/heads\//, '') : null;
  if (!BRANCH.test(source)) throw new Error('The step has no valid source branch (params.source)');
  if (tgt && !BRANCH.test(tgt)) throw new Error(`"${tgt}" is not a branch name`);
  let where;
  const repo = String(p.repo || '').trim();
  if (repo && path.isAbsolute(repo)) {
    const abs = git.repoAt(repo);
    let remote = '';
    try { remote = execFileSync('git', ['-C', abs, 'remote', 'get-url', 'origin'], { encoding: 'utf8', windowsHide: true }).trim(); } catch { /* no origin */ }
    const r = parseRemote(remote);
    if (!r) throw new Error(`${path.basename(abs)}'s origin is not an Azure Repos URL: raise the PR yourself`);
    where = { profile: profileForAdoOrg(r.org), project: r.project, repo: r.repo };
  } else {
    const org = p.org || plan.org;
    if (!org || !repo) throw new Error('Give params.repo (the local repo path), or org + project + repo');
    const profile = azure.profile(org);
    const project = p.project || profile.ado?.project;
    if (!project) throw new Error('Give params.project (the ADO project)');
    where = { profile, project, repo };
  }
  const list = (v) => (Array.isArray(v) ? v : v ? String(v).split(/[,;]\s*/) : []).map((x) => String(x).trim()).filter(Boolean);
  const workItems = list(p.workItems ?? p.workItem ?? p.workItemIds).map((x) => x.replace(/^(AB)?#/i, ''));
  if (workItems.some((x) => !/^\d+$/.test(x))) throw new Error('params.workItems must be work item numbers');
  return {
    ...where, source, target: tgt,
    title: String(p.title || s.summary || '').trim().slice(0, 400) || `Merge ${source}`,
    description: String(s.content || ''), draft: p.draft === true || p.isDraft === true,
    reviewers: list(p.reviewers), workItems,
  };
}

export function describe(s, plan) {
  const t = target(s, plan);
  return `Pull request ${t.source} → ${t.target || '(default branch)'} in ${azure.adoBase(t.profile)}/${t.project}/_git/${t.repo}${t.draft ? ' (draft)' : ''}`
    + `${t.reviewers.length ? `\nReviewers: ${t.reviewers.join(', ')}` : ''}${t.workItems.length ? `\nWork items: ${t.workItems.join(', ')}` : ''}\nTitle: ${t.title}`;
}

export async function runStep(s, plan) {
  const t = target(s, plan);
  const r = await azure.adoCreatePullRequest(t.profile, t);
  return r.existing
    ? `An active pull request already exists: !${r.id} ${r.title}\n${r.url}`
    : `Created pull request !${r.id} (${r.source.replace('refs/heads/', '')} → ${r.target.replace('refs/heads/', '')})\n${r.url}`;
}
