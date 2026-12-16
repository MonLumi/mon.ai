---
name: plan-code-change
description: Plan code and repository changes on my behalf and show them as a plan card: edit files (config, pipelines, rewrites, app settings in code), create a branch, commit, push, open a pull request, pull or switch branches in my local repos. Use when I ask you to change, fix, update or commit code, YAML or config in a repo, or to raise a PR. Not for live Azure or Cloudflare changes (plan-azure-change, plan-cloudflare-dashboard-change) or tickets (plan-ticket-change).
mon-model: opus
mon-effort: medium
mon-category: Actions
---

# Git / code actions

Input: the repo (or client) and what I want changed, e.g. `/plan-code-change CONT add the new redirect for /old-courses to the CD rewrite rules` or `/plan-code-change FAB bump the pipeline agent to windows-2025`.

You **propose** a plan with the `mcp__mon__propose_plan` tool (called `propose_plan` below), I review it. mon.ai runs each `git` step (file edits, branch, commit, push, pull) when I click its ▶ Run, so every value must be exact and runnable as-is.

## 1. Find the repo and read the code
- `git_repos` (filter by `org`) → the repo path, current branch, pending changes, ahead/behind. Pipelines and infra usually live in the client's `*DW-Pipelines` repo.
- **If the repo has uncommitted changes or is behind its remote**, say so in `checks`; plan a `pull` first, and never plan over my uncommitted work.
- `git_log` for recent commits on the files you'll touch (who changed them, why).
- `Grep` / `Glob` / `Read` to find every place that needs the change, and read enough around it to match the file's style. Check whether the same setting exists per environment (e.g. `*.prod.yml` vs `*.nonprod.yml`, transforms, `.env` files).
- `past_chats` for the same change before.

## 2. Decide the branch: current or new
Every repo in the plan needs a branch choice from me. Don't ask when I already made it:
- my message says it ("on the current branch", "new branch", a branch name), or
- this chat already settled it for **this repo** (I picked an option, or an earlier plan here used it). Reuse that choice for every later change or revision in the repo, and say which branch in `assumptions`. A different repo is a new question.

Otherwise **ask and stop**: no `propose_plan` in that answer. Say in one or two lines which repo it is, its current branch and anything that matters for the choice (uncommitted changes, behind its remote, protected branch), then end with these two lines, which mon.ai shows as buttons:

Next: /plan-code-change <repo name>: use the current branch <current branch> — commit and push there, no pull request
Next: /plan-code-change <repo name>: create a new branch <proposed name> — from <default branch>, with a pull request

- Use the real names, with no backticks or `*` in the lines. When I click one, plan the change I asked for earlier in this chat; don't ask me to repeat it.
- Several undecided repos: ask about all of them in one answer, two lines per repo (at most 3 repos at a time), and wait until each is settled before proposing.
- Detached HEAD: there is no current branch to use, so offer only the new branch.
- If `coordinate-changes` is running this skill, write `/coordinate-changes` in the lines instead.

## 3. Plan the steps
`action: git`, in this order:
`params.repo` is always the repo's absolute path from `git_repos`.
1. **Branch**
   - *New branch*: `params.command: ["switch","-c","<branch>"]` from the up-to-date default branch. Name: `fix/<ticket>-<short-desc>` or `feature/<short-desc>`. If an earlier plan in this chat already created it, stay on it (`switch` to it if it isn't checked out) instead of creating another.
   - *Current branch*: no branch step. If `git_repos` now shows a different branch than the one I chose, tell me and ask again.
2. **One step per file**: `params`: `repo`, `file` (path relative to the repo), `kind: edit | create | delete`.
   - `edit`: `content` is a **unified diff** of that one file (`--- a/…` / `+++ b/…` / `@@ -<line>,<n> +<line>,<n> @@` hunks, 3 lines of context, context copied exactly from the file you `Read`). No "…" or placeholders. mon.ai applies all hunks or none, and keeps the file's line endings.
   - `create`: `content` is the whole new file. `delete`: no content.
   - Two changes to the same file go in one step (several hunks), never two steps.
3. **Commit**: `params.command: ["commit","-m","<message>"]`; mon.ai stages exactly the files this plan changed (never my other uncommitted work). Message style matches `git_log` (often `#<ticket> <what>` or the ADO work item `AB#1234`).
4. **Push**: `["push","-u","origin","<branch>"]`. If the current branch I chose is `main`, `master`, `develop` or `release/*`, mon.ai refuses the push: make it a `manual` step with the exact `git push` command and `risk: high`.
5. **Pull request**: new branch only. Current branch: no pull request step, unless I ask for one. Also skip it if this chat already raised one for the branch (the push updates it). Use `action: ado_update` (Azure Repos only; mon.ai creates it when I click Run) with `params`: `repo` (the local repo path: mon.ai reads org / project / repo from its origin), `source` (the branch pushed in step 4), `target` (omit for the repo's default branch), `title`, `reviewers` (emails, only if I named them), `workItems` (numbers, e.g. from `AB#1234`), `draft: true` if I asked for a draft. PR description in `content` (plain markdown: what changed, why, how to test). For a GitHub or other remote, make it a `manual` step.

Rules:
- mon.ai runs only `switch [-c]`, `checkout [-b] <branch>`, `add <files>`, `commit -m`, `push [-u] <remote> <branch>`, `pull` (fast-forward) and `fetch`. Anything else (merge, rebase, reset, stash, tag…) is a `manual` step with the exact command.
- Don't plan an edit on a file with my uncommitted changes: mon.ai refuses it. Say so in `checks` instead.
- **Never** plan a push straight to `main` / `master` / `develop` / `release/*`, a force push, a rebase of a shared branch or a history rewrite: mon.ai refuses them. If I explicitly asked for one, or chose to work on that branch, make it a `manual` step with `risk: high`.
- Secrets: never put keys, passwords or connection strings in a diff. If the change needs one, add a `manual` step (Key Vault / pipeline variable / library) and reference it by name.
- If the change only takes effect after a pipeline run or deployment, add a `manual` step for that (which pipeline, which environment), or say that plan-azure-change should plan the deploy.
- Edits to pipelines, infra (Bicep/ARM/Terraform) or prod config are `risk: medium` or higher; say what they affect in `why`.
- Add a **verify** step: how to check it (build/pipeline to watch, the URL or setting to look at after deploy).

## 4. Propose
Call `propose_plan` once: `title`, `goal`, `org`, `ticketId` if any, the steps, `checks` (repo state and the files/lines you read) and `assumptions`. Then one or two sentences: what changes and what I must confirm (branch; for a new branch also the PR target and reviewers).
