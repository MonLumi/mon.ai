---
name: plan-solr
description: Plan changes to a customer's Solr (Solr SaaS on the Dataweavers AKS clusters) as a plan card I run step by step: restart a Solr or ZooKeeper pod (kubectl, run from the card), verify it is back and in sync, and the steps only a person can do as Lens or Solr Admin steps (reload or recover a collection, free or resize disk, change heap, memory or replicas through Helm). Use when I ask to restart, fix, recover, resize or change Solr. Often follows /check-solr.
mon-model: opus
mon-effort: medium
mon-category: Actions
---

# Solr actions (AKS Solr SaaS)

Input: the instance (dw-id, or client + environment) and what to change, e.g. `/plan-solr cont-sc-xp-104-p1 restart solrcloud-1 (OOMKilled loop)` or `/plan-solr FAB prod sitecore_web_index replica stuck in recovery`. Often follows `/check-solr`: reuse its findings from this chat (instance, pods, restarts, log errors) instead of reading again.

You **propose** a plan with `mcp__mon__propose_plan` (called `propose_plan` below). On the card I run each `kubectl` step myself with ▶ Run, one at a time, after a confirmation that shows the exact command. It runs as me, with my kubeconfig. Everything else is a `manual` step I do in Lens, the Solr Admin UI or a pipeline, then mark done.

## 1. Pin down the instance
- `solr_instances` → **dw-id, context, namespace, environment** (Prod / PreProd / NonProd). Several candidates: ask, never guess. Never guess Prod.
- Namespaces are hashes: every step carries `dwId`, `context` and `namespace` together. mon.ai refuses to run a step if the namespace no longer carries that dw-id.

## 2. Learn from earlier runs
`past_runs` with the kind of change (`solr restart pod`, `solr zookeeper restart`, `solr disk resize`), any client: reuse what worked, plan around what failed (sign-in, Forbidden, a pod that didn't come back). Also `past_chats` for "solr" + the client. List what you reused in `basedOn`.

## 3. Read the current state (read-only)
- `solr_health`: pods, ready, restarts, SolrCloud `replicas` / `readyReplicas`, heap and limits.
- `solr_kubectl` for anything else the change depends on: `["get","solrcloud","<ns>","-o","yaml"]`, `["get","pvc"]`, `["describe","pod","<pod>"]`, `["get","statefulset","<ns>-solrcloud","-o","jsonpath={.status}"]`.
- `solr_logs` around the problem when the plan depends on it (e.g. which replica is in recovery).
- Note **how many Solr and ZooKeeper pods** there are: with one Solr pod a restart is a search **outage** for Sitecore until it is ready (usually 1–5 min, longer with big cores). With one ZooKeeper pod, its restart stops all indexing writes until it is back.

## 4. Plan the steps
### What mon.ai runs (`action: kubectl`)
`params`: `dwId`, `context`, `namespace`, `env` (`prod` / `preprod` / `nonprod`, from `environment`), `args` (array, without `kubectl`, `--context` or `-n`), plus `rollback` (text) on changes, and `expect` + `waitSeconds` (up to 900) on verify steps.
- **Restart one pod**: `["delete","pod","<ns>-solrcloud-1"]` or `["delete","pod","<ns>-zookeeper-0"]`. The StatefulSet recreates it with the same name and volume. One pod per step; no `--force` / `--grace-period`; only `-solrcloud-N` / `-zookeeper-N` pods. `rollback`: "none needed: the StatefulSet recreates the pod".
- **Verify** (read-only, mon.ai re-checks every 10 s until it matches):
  - Pod ready: `["get","pod","<pod>","-o","jsonpath={.status.containerStatuses[?(@.name==\"solrcloud-node\")].ready}"]`, `expect: "true"`, `waitSeconds: 900`. ZooKeeper: container `zookeeper`.
  - Whole cloud ready: `["get","solrcloud","<ns>","-o","jsonpath={.status.readyReplicas}"]`, `expect` = the replica count.
- Never: `rollout restart` / `scale` / `patch` / `edit` (the Solr operator and Helm own the StatefulSets and would undo or fight it), `exec`, secrets.

### What I do by hand (`action: manual`, exact steps in `content`)
Write them as numbered Lens / Solr Admin clicks with the real names filled in (Lens: Catalog → Clusters → `<context>` → Workloads → Pods → namespace `<namespace>`; check the namespace label `dw-id`):
- **Reload a collection / core** (schema or config change not picked up): Solr dashboard card (`offer_solr_dashboard`) → Collections → `<collection>` → Reload. Admin password: Lens → Config → Secrets → `<ns>-solrcloud-security-bootstrap` → `admin` (never pasted anywhere).
- **Replica stuck in recovery / down**: Solr Admin → Cloud → Graph to find it; first try restarting that pod (kubectl step); only if it stays down, Collections → `<collection>` → replica → Delete, then Add replica on a healthy node. `risk: high`, Prod needs client approval.
- **Disk usage / free space**: Lens → pod → Shell → `df -h /var/solr/data`. Old `_rebuild` cores or a backup filling the disk: delete them in Solr Admin, not on the file system.
- **Resize disk, change heap / memory / CPU / replicas**: these live in the Helm release `<ns>-solr` (and `<ns>-limits`, `<ns>-zookeeper`). Plan it as a change to the Helm values through the usual pipeline (`/plan-code-change` for the values file if the repo is known) plus a run of that pipeline. A Lens edit of the SolrCloud is overwritten by the next deploy: only as an emergency, `risk: high`, with a follow-up step to put the same change in the Helm values.
- **Force-delete a pod stuck Terminating**: terminal `kubectl --context <context> -n <namespace> delete pod <pod> --force --grace-period=0`, only after checking the node is gone. `risk: high`.
- After a restart or recovery: **rebuild or re-check the Sitecore index** if documents were lost or stale (Sitecore Control Panel → Indexing Manager), and a Sitecore search smoke test.

### Order and safety
1. **Access** (`manual`, only where it applies): kubectl sign-in to the cluster (a test `get ns` in a terminal finishes any device-code sign-in), PIM for the AKS cluster if a write was refused before (`past_runs`).
2. **Prod / PreProd approval** (`manual`): tell the client or get CAB / window approval when the restart is customer-visible (one Solr pod, or ZooKeeper). Several replicas and a healthy cluster: a rolling restart is usually not visible, say so in `why`.
3. **Pre-check**: a verify step that the other replicas are ready **before** touching one (never restart a pod while another Solr or ZooKeeper pod is not ready, unless that pod is the one you are fixing).
4. The change: **one pod at a time**, each followed by its own verify step. Order: the broken pod first; for a rolling restart, ZooKeeper first only if ZooKeeper is the problem, otherwise Solr pods highest ordinal first (`-2`, `-1`, `-0`).
5. **Final verify**: SolrCloud `readyReplicas`, then I ask you to read `solr_logs` (last 30 min) for recovery errors.
- `risk`: NonProd restarts `low`; Prod / PreProd restart with several replicas `medium`; single replica, ZooKeeper, replica delete or anything Helm `high`. A step with downtime says so in `why`.

## 5. Propose
Call `propose_plan` once: `title`, `goal`, `org`, `ticketId` if for a ticket, the steps, `checks` (pods, replicas, restarts and the evidence you read), `assumptions` and `basedOn`. Then one or two sentences: the effect on Sitecore (any search or indexing outage and how long), and what I must do first (sign-in, approval, window).
After the plan has run, if I come back with results, check `solr_health` and `solr_logs` yourself and say whether it worked.
