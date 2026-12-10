---
name: check-pipeline
description: Find out why an Azure DevOps pipeline run failed, hung or behaved oddly (build, YAML deploy, classic release, slot swap, TDS / item sync, warm-up, infrastructure) from a run link, a pipeline name, a ticket or "the last deploy": reads the run's stage/task tree and the failed task's log, then the pipeline YAML, templates and scripts behind that step, and says the cause and the safe fix. Use when asked to check, read or explain a pipeline, build, release, deployment run or its log.
mon-model: sonnet
mon-effort: medium
mon-category: Investigation
---

# Pipeline check (Azure DevOps)

Goal: answer "What failed in this run, why, and what should be done?" with evidence from the log and the pipeline definition.

## Input
At least one of:
- A run link (`…/_build/results?buildId=…`, `…/_releaseProgress?releaseId=…`), optionally with the failing task (`&t=…`)
- A client and pipeline name, or "the last deploy to PROD / UAT"
- A Zendesk ticket number that mentions a deployment

## Steps
0. **Reuse first.** If a ticket is given, read it with `zendesk_ticket`. Check `past_chats` for the pipeline or the error.

1. **Find the run.**
   - Link given: go straight to step 2 with `url`.
   - Otherwise `ado_pipelines` (search words from the name, e.g. "CD PROD") for the id and project, then `ado_pipeline_runs` (`result: failed`, or `days`) for the run. Note when the last good run was and what changed since (branch, commit message, who queued it).

2. **Read the run** with `ado_run_log`.
   - The tree shows which stage / job / task failed and the issues with their log line. Skipped stages after a failure are a consequence, not a cause.
   - The failed task's log comes shrunk: issue lines first, then the tail. The first real error is usually above the generic "process failed because lines were written to STDERR" line: use `fromLine` / `toLine` around the line an issue points to, or `grep`.
   - `succeededWithIssues` tasks before the failure often hold the real cause (e.g. a warm-up returning 500 before a sync step cannot reach the site).
   - Compare with the last successful run of the same pipeline (`ado_pipeline_runs`, then `ado_run_log` with `task`) when it is not obvious what changed.

3. **Read the pipeline** with `ado_pipeline_definition` (pass the run's branch as `ref`) when you need what the step does: its template, parameters, conditions or the script it runs. Follow templates (`file.yml@alias` → the repo in `repoAliases`) with `ado_repo_file`, or Read / Grep the `localClone` when it is current. Custom Dataweavers tasks (e.g. DWTDSPublish) run scripts packaged in the task: their log shows the script path and line.

4. **Interpret.**
   | Evidence | Likely cause |
   |---|---|
   | Warm-up / HTTP check returns 500, `Could not load file or assembly` | The deployed build is broken on that slot (binding / package mismatch): look at the build artifact and recent code changes |
   | `Could not contact server …/api/TDS/…`, retries then fail | The slot app is down or not warmed up (often caused by the error above), or access restriction / IP not opened for the agent |
   | Slot swap `warmup requests … timed out` | Staging slot app does not start: check its logs (`azure_cli`, `azure_chart`) |
   | `AuthorizationFailed`, `403`, OIDC / service connection errors | Service connection or role assignment expired or missing, or a transient token error (retry) |
   | Agent / `ECONNRESET` / timeout once, earlier runs fine | Transient: re-run the failed stage |
   | Fails at the same step in every run since a commit | That change: name the commit and file |

5. **Related signals.** If the run deployed to an environment with an incident, check the app around the run time (`incident_timeline`, `azure_chart`) and say whether the deploy lines up with it.

## Output
1. **Verdict:** what failed (stage → task), the cause, confidence (high / medium / low) and the one check that would confirm it.
2. **Run:** pipeline, run number and link, branch / commit, queued by, started / finished (UTC and Sydney time), last good run.
3. **Evidence:** the key log lines (a few, with line numbers) and the YAML / script part that explains them.
4. **Next steps**, narrowest first, each marked *user runs*: re-run the failed stage, fix in code (the file), or a change to Azure / the pipeline through `propose_plan`. Never claim a run was queued or anything was changed.
5. If the customer needs an update, a short holding message in a draft block.
