// Azure DevOps pipelines, read-only: definitions (YAML / classic build / classic release), runs, run timelines and logs,
// and files in ADO repos (pipeline YAML, templates, scripts). Every call is a GET through azure.adoGet.
import { adoGet, adoBase, profile, profiles } from './azure.js';
import * as git from './git.js';

const V = 'api-version=7.1';
const enc = encodeURIComponent;
const MAX_PROJECTS = 40;
const iso = (t) => (t ? String(t).replace(/\.\d+Z$/, 'Z') : null);
const mins = (a, b) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 6000) / 10 : null);
const shortRef = (r) => (r ? String(r).replace(/^refs\/heads\//, '') : null);
const looksLikeId = (v) => /^\d+$/.test(String(v ?? '').trim());

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

async function projectsOf(p, project) {
  if (project) return [project];
  if (p.ado?.project) return [p.ado.project];
  const r = await adoGet(p, `_apis/projects?$top=500&${V}`);
  const names = r.value.map((x) => x.name).sort();
  if (names.length > MAX_PROJECTS) throw new Error(`${p.org} has ${names.length} ADO projects; pass project (one of: ${names.join(', ')})`);
  return names;
}

function needProject(p, project) {
  const proj = project || p.ado?.project;
  if (!proj) throw new Error(`Pass project (${p.org} has no default ADO project). ado_pipelines lists pipelines with their project.`);
  return proj;
}

/** A local clone of an ADO repo under the repo roots, so the agent can Read / Grep it instead of fetching file by file. */
function localClone(p, repoName) {
  if (!repoName) return null;
  const orgName = adoBase(p).split('/').pop().toLowerCase();
  const want = `/_git/${repoName}`.toLowerCase();
  const hit = git.list().repos.find((r) => {
    const remote = decodeURIComponent(String(r.remote || '')).toLowerCase();
    return remote.endsWith(want) && remote.includes(orgName);
  });
  return hit ? { path: hit.path, branch: hit.branch, behind: hit.behind || 0 } : null;
}

// ---------- Pipeline URLs pasted by the user ----------
/** https://dev.azure.com/org/project/_build/results?buildId=1&t=<task> or .../_releaseProgress?releaseId=1 */
export function parseUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw new Error(`Not a URL: ${url}`); }
  const p = profiles().find((x) => x.ado?.orgUrl && u.href.toLowerCase().startsWith(`${x.ado.orgUrl.replace(/\/$/, '').toLowerCase()}/`)
    || x.ado?.orgUrl && u.href.toLowerCase().startsWith(`${adoBase(x, { release: true }).toLowerCase()}/`));
  if (!p) throw new Error('No mon.ai client has this ADO organization configured (Settings → Clients → ADO organization URL)');
  const rest = decodeURIComponent(u.pathname).replace(/^\/+/, '').split('/');
  if (/dev\.azure\.com$/i.test(u.hostname)) rest.shift(); // org segment
  const project = rest[0];
  const q = u.searchParams;
  if (q.get('buildId')) return { org: p.org, project, kind: 'build', runId: Number(q.get('buildId')), recordId: q.get('t') || q.get('j') || null };
  if (q.get('releaseId')) return { org: p.org, project, kind: 'release', runId: Number(q.get('releaseId')) };
  if (q.get('definitionId')) return { org: p.org, project, kind: /_release/i.test(u.pathname) ? 'release' : 'build', pipeline: q.get('definitionId') };
  throw new Error('Unrecognised ADO pipeline URL: expected buildId, releaseId or definitionId in it');
}

// ---------- Definitions ----------
const buildDefSummary = (d) => ({
  kind: 'build', project: d.project?.name, id: d.id, name: d.name, folder: d.path === '\\' ? undefined : d.path,
  type: d.process?.type === 2 ? 'yaml' : 'classic', yaml: d.process?.yamlFilename, repo: d.repository?.name,
  disabled: d.queueStatus && d.queueStatus !== 'enabled' ? d.queueStatus : undefined,
  latest: d.latestBuild ? { runId: d.latestBuild.id, number: d.latestBuild.buildNumber, status: d.latestBuild.status, result: d.latestBuild.result, branch: shortRef(d.latestBuild.sourceBranch), finished: iso(d.latestBuild.finishTime) } : undefined,
});

/** Build and classic release pipelines, optionally filtered by a word in the name / folder / YAML path / repo. */
export async function pipelines({ org, project, search, top = 80 }) {
  const p = profile(org);
  const projects = await projectsOf(p, project);
  const q = String(search || '').toLowerCase().split(/\s+/).filter(Boolean);
  const match = (...xs) => { const s = xs.filter(Boolean).join(' ').toLowerCase(); return q.every((w) => s.includes(w)); };
  const per = await pool(projects, 6, async (proj) => {
    const [b, r] = await Promise.all([
      adoGet(p, `${enc(proj)}/_apis/build/definitions?includeAllProperties=true&includeLatestBuilds=true&${V}`).catch((e) => ({ error: e.message })),
      adoGet(p, `${enc(proj)}/_apis/release/definitions?$expand=environments&${V}`, { release: true }).catch(() => ({ value: [] })),
    ]);
    if (b.error && projects.length === 1) throw new Error(b.error);
    const builds = (b.value || []).map(buildDefSummary).filter((d) => match(d.name, d.folder, d.yaml, d.repo, d.project));
    const releases = (r.value || []).map((d) => ({
      kind: 'release', project: proj, id: d.id, name: d.name, folder: d.path === '\\' ? undefined : d.path,
      environments: (d.environments || []).map((e) => e.name),
    })).filter((d) => match(d.name, d.folder, d.project, ...d.environments));
    return [...builds, ...releases];
  });
  const all = per.flat();
  return {
    org: p.org, projects, count: all.length,
    pipelines: all.slice(0, top),
    ...(all.length > top ? { note: `${all.length - top} more: narrow with search or project` } : {}),
  };
}

async function resolveBuildDef(p, proj, pipeline) {
  if (looksLikeId(pipeline)) return Number(pipeline);
  const r = await adoGet(p, `${enc(proj)}/_apis/build/definitions?name=${enc(pipeline)}&${V}`);
  if (r.value?.length) return r.value[0].id;
  const all = await adoGet(p, `${enc(proj)}/_apis/build/definitions?${V}`);
  const hits = all.value.filter((d) => d.name.toLowerCase().includes(String(pipeline).toLowerCase()));
  if (hits.length === 1) return hits[0].id;
  throw new Error(hits.length ? `Several pipelines match "${pipeline}": ${hits.map((d) => `${d.id} ${d.name}`).join('; ')}` : `No build pipeline named "${pipeline}" in ${proj}`);
}

async function resolveReleaseDef(p, proj, pipeline) {
  if (looksLikeId(pipeline)) return Number(pipeline);
  const all = await adoGet(p, `${enc(proj)}/_apis/release/definitions?searchText=${enc(pipeline)}&${V}`, { release: true });
  const exact = all.value.find((d) => d.name.toLowerCase() === String(pipeline).toLowerCase());
  if (exact) return exact.id;
  if (all.value.length === 1) return all.value[0].id;
  throw new Error(all.value.length ? `Several release pipelines match "${pipeline}": ${all.value.map((d) => `${d.id} ${d.name}`).join('; ')}` : `No release pipeline named "${pipeline}" in ${proj}`);
}

// ---------- Runs ----------
const buildRun = (p, b) => ({
  kind: 'build', project: b.project?.name, runId: b.id, number: b.buildNumber, pipeline: b.definition?.name, pipelineId: b.definition?.id,
  status: b.status, result: b.result, reason: b.reason, branch: shortRef(b.sourceBranch), commit: b.sourceVersion?.slice(0, 8),
  message: b.triggerInfo?.['ci.message'] || b.triggerInfo?.['pr.title'] || undefined,
  requestedFor: b.requestedFor?.displayName, queued: iso(b.queueTime), started: iso(b.startTime), finished: iso(b.finishTime),
  minutes: mins(b.startTime, b.finishTime) ?? undefined,
  url: `${adoBase(p)}/${enc(b.project?.name)}/_build/results?buildId=${b.id}`,
});

const releaseRun = (p, proj, r) => ({
  kind: 'release', project: proj, runId: r.id, name: r.name, pipeline: r.releaseDefinition?.name, pipelineId: r.releaseDefinition?.id,
  status: r.status, reason: r.reason, created: iso(r.createdOn), createdBy: r.createdBy?.displayName,
  environments: (r.environments || []).map((e) => ({ name: e.name, status: e.status })),
  url: `${adoBase(p)}/${enc(proj)}/_releaseProgress?releaseId=${r.id}`,
});

/**
 * Recent runs, newest first. kind build covers YAML and classic build pipelines; release covers classic release pipelines.
 * result: succeeded | partiallySucceeded | failed | canceled (build only). status: inProgress | completed | notStarted | all.
 */
export async function runs({ org, project, pipeline, kind = 'build', branch, result, status, days, top = 20 }) {
  const p = profile(org);
  top = Math.min(Math.max(1, top), 100);
  const since = days ? new Date(Date.now() - days * 86_400_000).toISOString() : null;
  if (pipeline && !project && !p.ado?.project) throw new Error('Pass project with pipeline (ado_pipelines shows each pipeline\'s project).');
  const projects = await projectsOf(p, project);
  const per = await pool(projects, 6, async (proj) => {
    if (kind === 'release') {
      const def = pipeline ? await resolveReleaseDef(p, proj, pipeline) : null;
      const qs = [`$expand=environments`, `$top=${top}`, def ? `definitionId=${def}` : '', since ? `minCreatedTime=${since}` : '', V].filter(Boolean).join('&');
      const r = await adoGet(p, `${enc(proj)}/_apis/release/releases?${qs}`, { release: true }).catch((e) => (projects.length === 1 ? Promise.reject(e) : { value: [] }));
      return r.value.map((x) => releaseRun(p, proj, x));
    }
    const def = pipeline ? await resolveBuildDef(p, proj, pipeline) : null;
    const qs = [`$top=${top}`, 'queryOrder=queueTimeDescending', def ? `definitions=${def}` : '',
      branch ? `branchName=${enc(branch.startsWith('refs/') ? branch : `refs/heads/${branch}`)}` : '',
      result ? `resultFilter=${result}` : '', status ? `statusFilter=${status}` : '', since ? `minTime=${since}` : '', V].filter(Boolean).join('&');
    const r = await adoGet(p, `${enc(proj)}/_apis/build/builds?${qs}`).catch((e) => (projects.length === 1 ? Promise.reject(e) : { value: [] }));
    return r.value.map((x) => buildRun(p, x));
  });
  const list = per.flat().sort((a, b) => String(b.queued || b.created).localeCompare(String(a.queued || a.created))).slice(0, top);
  return { org: p.org, kind, count: list.length, runs: list };
}

// ---------- Logs ----------
const TS = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?Z ?/;
const ISSUE = /##\[(error|warning)\]|^\s*WARN(ING)?\b|\b(error|exception|fatal|failed|failure|denied|unauthori[sz]ed|forbidden|timed? ?out)\b/i;
const NOISE = /^##\[(section|command|group|endgroup|debug)\]/;

/**
 * Shrinks one task log for the model: timestamps stripped (first / last kept), runs of the same line collapsed with ×N,
 * error / warning lines (deduplicated, with their line numbers), then the tail, a grep, or a line range.
 */
export function reduceLog(raw, { tail = 80, grep, fromLine, toLine, context = 2 } = {}) {
  const lines = String(raw).split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  let first = null, last = null;
  const rows = lines.map((l, i) => {
    const m = l.match(TS);
    if (m) { first ||= m[1]; last = m[1]; }
    return { n: i + 1, t: m ? l.slice(m[0].length) : l };
  });
  // Consecutive lines of the same shape (only numbers / hashes differ) become one line with ×N.
  const shape = (t) => t.replace(/[0-9a-f]{6,}/gi, '#').replace(/\d+/g, '#');
  const collapse = (list) => {
    const out = [];
    for (const r of list) {
      const prev = out.at(-1);
      if (prev && prev.shape === shape(r.t) && prev.last === r.n - 1) { prev.count++; prev.last = r.n; prev.same &&= prev.t === r.t; } else out.push({ ...r, shape: shape(r.t), count: 1, last: r.n, same: true });
    }
    return out.map((r) => `${r.n}${r.count > 1 ? `-${r.last}` : ''}: ${r.t.slice(0, 600)}${r.count > 1 ? `  (×${r.count}${r.same ? '' : ' similar'})` : ''}`);
  };
  const seen = new Map();
  for (const r of rows) {
    if (!r.t.trim() || NOISE.test(r.t) || !ISSUE.test(r.t)) continue;
    const key = r.t.replace(/\d+/g, '#').slice(0, 300);
    const s = seen.get(key);
    if (s) { s.count++; s.lastLine = r.n; } else seen.set(key, { line: r.n, text: r.t.slice(0, 600), count: 1 });
  }
  const issues = [...seen.values()];
  const out = { lines: lines.length, firstTime: first, lastTime: last };
  out.issueLines = issues.slice(0, 40).map((s) => `${s.line}: ${s.text}${s.count > 1 ? `  (×${s.count}, last at ${s.lastLine})` : ''}`);
  if (issues.length > 40) out.moreIssueLines = issues.length - 40;
  if (fromLine || toLine) {
    const a = Math.max(1, fromLine || 1), b = Math.min(lines.length, toLine || a + 199, a + 499);
    out.range = collapse(rows.slice(a - 1, b));
  } else if (grep) {
    let re;
    try { re = new RegExp(grep, 'i'); } catch { re = new RegExp(grep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); }
    const keep = new Set();
    rows.forEach((r, i) => { if (re.test(r.t)) for (let k = Math.max(0, i - context); k <= Math.min(rows.length - 1, i + context); k++) keep.add(k); });
    const picked = [...keep].sort((x, y) => x - y).slice(0, 300).map((k) => rows[k]);
    out.grep = collapse(picked);
    if (keep.size > 300) out.grepTruncated = keep.size;
  } else {
    const collapsed = collapse(rows.filter((r) => !NOISE.test(r.t) || /^##\[(section)\]/.test(r.t)));
    out.tail = collapsed.slice(-Math.min(Math.max(10, tail), 400));
  }
  return out;
}

/** Stage → job → task tree from a build timeline, with only what helps: results, durations, issues, log ids. */
function buildTree(records) {
  const kids = new Map();
  for (const r of records) { const k = r.parentId || 'root'; if (!kids.has(k)) kids.set(k, []); kids.get(k).push(r); }
  for (const list of kids.values()) list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.startTime).localeCompare(String(b.startTime)));
  const node = (r) => {
    const children = (kids.get(r.id) || []).filter((c) => !/^Checkpoint/.test(c.type) || c.state !== 'completed' || c.result === 'failed');
    const n = {
      type: r.type, name: r.name, state: r.state !== 'completed' ? r.state : undefined, result: r.result || undefined,
      minutes: mins(r.startTime, r.finishTime) ?? undefined, recordId: r.type === 'Task' ? r.id : undefined, logId: r.log?.id,
      issues: (r.issues || []).slice(0, 5).map((i) => `${i.type}: ${String(i.message).slice(0, 400)}${i.data?.logFileLineNumber ? ` (log line ${i.data.logFileLineNumber})` : ''}`),
    };
    if (!n.issues.length) delete n.issues;
    if (r.type === 'Task') return n;
    // Phases are an extra level between stage and job in YAML runs: fold them away.
    const sub = children.flatMap((c) => (c.type === 'Phase' ? (kids.get(c.id) || []).map(node) : [node(c)]));
    const okTasks = sub.filter((c) => c.type === 'Task' && ['succeeded', 'skipped'].includes(c.result) && !c.issues);
    n.children = sub.filter((c) => !okTasks.includes(c));
    if (okTasks.length) n.okTasks = okTasks.length;
    if (!n.children.length) delete n.children;
    return n;
  };
  const roots = (kids.get('root') || []).filter((r) => r.type !== 'Checkpoint');
  return roots.map(node);
}

async function buildLog({ p, proj, runId, recordId, logId, task, ...opts }) {
  const [b, t] = await Promise.all([
    adoGet(p, `${enc(proj)}/_apis/build/builds/${runId}?${V}`),
    adoGet(p, `${enc(proj)}/_apis/build/builds/${runId}/timeline?${V}`),
  ]);
  const records = t?.records || [];
  const tasks = records.filter((r) => r.type === 'Task' && r.log?.id);
  let targets;
  if (logId) targets = [{ name: `log ${logId}`, log: { id: logId } }];
  else if (recordId) targets = records.filter((r) => r.id === recordId && r.log?.id);
  else if (task) {
    const q = String(task).toLowerCase();
    targets = tasks.filter((r) => r.name.toLowerCase().includes(q)).slice(0, 3);
  } else {
    targets = tasks.filter((r) => r.result === 'failed').slice(0, 3);
    if (!targets.length && b.result && b.result !== 'succeeded') targets = tasks.filter((r) => r.result === 'succeededWithIssues' || r.errorCount).slice(0, 2);
  }
  const logs = await pool(targets, 3, async (r) => {
    const raw = await adoGet(p, `${enc(proj)}/_apis/build/builds/${runId}/logs/${r.log.id}?${V}`, { text: true });
    return { task: r.name, logId: r.log.id, result: r.result, ...reduceLog(raw, opts) };
  });
  return {
    run: buildRun(p, b),
    timeline: buildTree(records),
    logs,
    ...(!logs.length ? { note: task ? `No task matching "${task}" has a log` : 'No failed task: pass task (name) or logId to read a log' } : {}),
  };
}

async function releaseLog({ p, proj, runId, task, environment, ...opts }) {
  const r = await adoGet(p, `${enc(proj)}/_apis/release/releases/${runId}?${V}`, { release: true });
  const envs = (r.environments || []).filter((e) => !environment || e.name.toLowerCase().includes(String(environment).toLowerCase()));
  const all = [];
  const tree = envs.map((e) => {
    const attempt = (e.deploySteps || []).at(-1);
    const phases = (attempt?.releaseDeployPhases || []).map((ph) => ({
      name: ph.name, status: ph.status,
      jobs: (ph.deploymentJobs || []).map((j) => {
        const tasks = (j.tasks || []).map((tk) => {
          const n = { name: tk.name, status: tk.status, minutes: mins(tk.startTime, tk.finishTime) ?? undefined,
            issues: (tk.issues || []).slice(0, 5).map((i) => `${i.issueType || i.type}: ${String(i.message).slice(0, 400)}`) };
          if (!n.issues.length) delete n.issues;
          all.push({ env: e.name, tk, n });
          return n;
        });
        const ok = tasks.filter((x) => ['succeeded', 'skipped'].includes(x.status) && !x.issues);
        return { name: j.job?.name, status: j.job?.status, tasks: tasks.filter((x) => !ok.includes(x)), okTasks: ok.length || undefined };
      }),
    }));
    return { environment: e.name, status: e.status, attempt: attempt?.attempt, phases };
  });
  let targets;
  if (task) { const q = String(task).toLowerCase(); targets = all.filter((x) => x.tk.name.toLowerCase().includes(q)); }
  else targets = all.filter((x) => ['failed', 'canceled'].includes(x.tk.status) || x.tk.status === 'partiallySucceeded');
  targets = targets.filter((x) => x.tk.logUrl).slice(0, 3);
  const logs = await pool(targets, 3, async (x) => {
    const raw = await adoGet(p, x.tk.logUrl, { text: true });
    return { environment: x.env, task: x.tk.name, status: x.tk.status, ...reduceLog(raw, opts) };
  });
  return {
    run: releaseRun(p, proj, r),
    artifacts: (r.artifacts || []).map((a) => ({ alias: a.alias, type: a.type, source: a.definitionReference?.definition?.name, version: a.definitionReference?.version?.name, branch: shortRef(a.definitionReference?.branch?.name) })),
    environments: tree,
    logs,
    ...(!logs.length ? { note: task ? `No task matching "${task}" has a log` : 'No failed task: pass task (name) to read a log' } : {}),
  };
}

/** One run: its stage / job / task tree, and the reduced logs of the failed tasks (or of the task asked for). */
export async function runLog({ url, org, project, runId, kind = 'build', ...opts }) {
  if (url) {
    const u = parseUrl(url);
    ({ org, project, kind } = u);
    if (!u.runId) throw new Error('This URL is a pipeline, not a run: use ado_pipeline_runs');
    runId = u.runId;
    if (u.recordId && !opts.task && !opts.logId) opts.recordId = u.recordId;
  }
  if (!org || !runId) throw new Error('Pass url, or org and runId');
  const p = profile(org);
  const proj = needProject(p, project);
  return kind === 'release' ? releaseLog({ p, proj, runId, ...opts }) : buildLog({ p, proj, runId, ...opts });
}

// ---------- Definitions in full (the pipeline "script") ----------
const vars = (v) => Object.fromEntries(Object.entries(v || {}).map(([k, x]) => [k, x?.isSecret ? '(secret)' : x?.value ?? '']));
const inputs = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v).slice(0, 8000)]));

async function taskNames(p, ids) {
  const out = new Map();
  await pool([...new Set(ids)].filter(Boolean), 4, async (id) => {
    const r = await adoGet(p, `_apis/distributedtask/tasks/${id}?${V}`).catch(() => null);
    const t = r?.value?.[0] || r;
    if (t?.name) out.set(id, t.friendlyName ? `${t.name} (${t.friendlyName})` : t.name);
  });
  return out;
}

async function repoItem(p, proj, repoId, filePath, ref) {
  const vt = /^[0-9a-f]{40}$/i.test(ref || '') ? 'commit' : 'branch';
  const scope = proj ? `${enc(proj)}/` : '';
  const qs = `path=${enc(filePath)}&includeContent=true${ref ? `&versionDescriptor.version=${enc(shortRef(ref))}&versionDescriptor.versionType=${vt}` : ''}&${V}`;
  return adoGet(p, `${scope}_apis/git/repositories/${enc(repoId)}/items?${qs}`);
}

/** resources.repositories aliases → repo names, so "x.yml@_DW-Pipelines" can be read from the DW-Pipelines repo. */
function repoAliases(yaml) {
  const out = {};
  let alias = null;
  for (const line of String(yaml).split(/\r?\n/)) {
    const a = line.match(/^\s*-\s*repository:\s*['"]?([^'"\s#]+)/);
    if (a) { alias = a[1]; continue; }
    const n = alias && line.match(/^\s*name:\s*['"]?([^'"\s#]+)/);
    if (n) { out[alias] = n[1].split('/').pop(); alias = null; }
  }
  return out;
}

const templateRefs = (yaml) => [...new Set([...String(yaml).matchAll(/^\s*(?:-\s*)?template:\s*['"]?([^'"\s#]+)/gm)].map((m) => m[1]))];

/** The pipeline itself: a YAML pipeline's file (and the templates it names), or a classic build / release's steps with their inputs and inline scripts. */
export async function definition({ url, org, project, pipeline, kind = 'build', ref }) {
  if (url) ({ org, project, kind, pipeline } = { ...parseUrl(url), ...(pipeline ? { pipeline } : {}) });
  if (!org || !pipeline) throw new Error('Pass url, or org and pipeline (id or name)');
  const p = profile(org);
  const proj = needProject(p, project);
  const base = adoBase(p);

  if (kind === 'release') {
    const id = await resolveReleaseDef(p, proj, pipeline);
    const d = await adoGet(p, `${enc(proj)}/_apis/release/definitions/${id}?${V}`, { release: true });
    const ids = (d.environments || []).flatMap((e) => (e.deployPhases || []).flatMap((ph) => (ph.workflowTasks || []).map((t) => t.taskId)));
    const names = await taskNames(p, ids);
    return {
      kind: 'release', project: proj, id: d.id, name: d.name, folder: d.path, url: `${base}/${enc(proj)}/_release?definitionId=${d.id}&view=all`,
      variables: vars(d.variables), variableGroups: d.variableGroups,
      artifacts: (d.artifacts || []).map((a) => ({ alias: a.alias, type: a.type, source: a.definitionReference?.definition?.name, defaultBranch: shortRef(a.definitionReference?.defaultVersionBranch?.name) })),
      triggers: (d.triggers || []).map((t) => ({ type: t.triggerType, artifact: t.artifactAlias })),
      environments: (d.environments || []).map((e) => ({
        name: e.name, variables: vars(e.variables),
        conditions: (e.conditions || []).map((c) => `${c.conditionType}: ${c.name}${c.value ? ` ${c.value}` : ''}`),
        approvals: (e.preDeployApprovals?.approvals || []).filter((a) => !a.isAutomated).map((a) => a.approver?.displayName).filter(Boolean),
        phases: (e.deployPhases || []).map((ph) => ({
          name: ph.name, type: ph.phaseType, condition: ph.deploymentInput?.condition,
          tasks: (ph.workflowTasks || []).map((t) => ({
            name: t.name, task: `${names.get(t.taskId) || t.taskId}@${t.version}`, enabled: t.enabled === false ? false : undefined,
            condition: t.condition && t.condition !== 'succeeded()' ? t.condition : undefined, inputs: inputs(t.inputs),
          })),
        })),
      })),
    };
  }

  const id = await resolveBuildDef(p, proj, pipeline);
  const d = await adoGet(p, `${enc(proj)}/_apis/build/definitions/${id}?${V}`);
  const repo = d.repository ? { name: d.repository.name, type: d.repository.type, id: d.repository.id, defaultBranch: shortRef(d.repository.defaultBranch) } : null;
  const common = {
    project: proj, id: d.id, name: d.name, folder: d.path, url: `${base}/${enc(proj)}/_build?definitionId=${d.id}`,
    repo, localClone: repo?.type === 'TfsGit' ? localClone(p, repo.name) : null,
    variables: vars(d.variables), variableGroups: (d.variableGroups || []).map((g) => g.name),
    triggers: (d.triggers || []).map((t) => ({ type: t.triggerType, branches: t.branchFilters?.length ? t.branchFilters : undefined, paths: t.pathFilters?.length ? t.pathFilters : undefined, fromYaml: t.settingsSourceType === 2 || undefined })),
  };
  if (d.process?.type === 2) {
    const yamlPath = d.process.yamlFilename;
    let yaml = null, fetchError;
    if (repo?.type === 'TfsGit') {
      try { yaml = (await repoItem(p, null, repo.id, yamlPath, ref || repo.defaultBranch)).content; } catch (e) { fetchError = e.message; }
    } else fetchError = `The YAML lives in a ${repo?.type} repository (${repo?.name}); mon.ai only reads Azure Repos. Look for a local clone with git_repos.`;
    return {
      kind: 'yaml', ...common, yamlPath, ref: ref || repo?.defaultBranch,
      yaml: yaml != null ? (yaml.length > 40_000 ? `${yaml.slice(0, 40_000)}\n… [truncated: ${yaml.length} characters]` : yaml) : undefined,
      templates: yaml ? templateRefs(yaml) : undefined,
      repoAliases: yaml ? repoAliases(yaml) : undefined,
      ...(fetchError ? { fetchError } : {}),
      hint: 'Read templates with ado_repo_file (relative to this YAML\'s folder; name@alias means another repo under resources.repositories), or Read / Grep the local clone.',
    };
  }
  const phases = d.process?.phases || [];
  const names = await taskNames(p, phases.flatMap((ph) => (ph.steps || []).map((s) => s.task?.id)));
  return {
    kind: 'classic', ...common,
    phases: phases.map((ph) => ({
      name: ph.name, condition: ph.condition,
      steps: (ph.steps || []).map((s) => ({
        name: s.displayName, task: `${names.get(s.task?.id) || s.task?.id}@${s.task?.versionSpec}`, enabled: s.enabled === false ? false : undefined,
        condition: s.condition && s.condition !== 'succeeded()' ? s.condition : undefined, inputs: inputs(s.inputs),
      })),
    })),
  };
}

// ---------- Files in ADO repos (templates, scripts) ----------
/** A file's content or a folder's entries in an Azure Repos repo. repo: name or id (searched across the org when no project). */
export async function repoFile({ org, project, repo, path: filePath = '/', ref }) {
  const p = profile(org);
  let repoId = repo, proj = project || p.ado?.project || null;
  if (!/^[0-9a-f-]{36}$/i.test(repo)) {
    const list = await adoGet(p, `${proj ? `${enc(proj)}/` : ''}_apis/git/repositories?${V}`);
    const hits = list.value.filter((r) => r.name.toLowerCase() === String(repo).toLowerCase());
    if (!hits.length) throw new Error(`No repo "${repo}"${proj ? ` in ${proj}` : ''}. Repos: ${list.value.map((r) => `${r.name} (${r.project?.name})`).slice(0, 60).join(', ')}`);
    if (hits.length > 1) throw new Error(`Several repos named "${repo}": pass project (${hits.map((r) => r.project?.name).join(', ')})`);
    repoId = hits[0].id; proj = hits[0].project?.name;
  }
  const vt = /^[0-9a-f]{40}$/i.test(ref || '') ? 'commit' : 'branch';
  const ver = ref ? `&versionDescriptor.version=${enc(shortRef(ref))}&versionDescriptor.versionType=${vt}` : '';
  const scope = proj ? `${enc(proj)}/` : '';
  const meta = await adoGet(p, `${scope}_apis/git/repositories/${enc(repoId)}/items?scopePath=${enc(filePath)}&recursionLevel=OneLevel${ver}&${V}`);
  const self = meta.value?.[0];
  const local = localClone(p, repo);
  if (self?.isFolder) {
    return { repo, project: proj, ref: ref || null, path: self.path, localClone: local,
      entries: meta.value.slice(1).map((x) => (x.isFolder ? `${x.path}/` : x.path)) };
  }
  const item = await repoItem(p, proj, repoId, filePath, ref);
  const content = String(item.content ?? '');
  return { repo, project: proj, ref: ref || null, path: item.path, commit: item.commitId?.slice(0, 8), localClone: local,
    content: content.length > 50_000 ? `${content.slice(0, 50_000)}\n… [truncated: ${content.length} characters]` : content };
}
