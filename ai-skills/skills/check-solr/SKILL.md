---
name: check-solr
description: Check a customer's Solr (Solr SaaS on the Dataweavers AKS clusters) when Sitecore search or indexing misbehaves - search results missing or stale, index rebuild failing, "Solr is unavailable" / connection errors in Sitecore logs, xDB index errors, slow search, disk full: finds the client's instance by dw-id, checks pods, restarts, volumes and the Solr ERROR/WARN logs with kubectl, links them to the Sitecore symptom, gives Lens steps for what only a person can check, and offers the Solr dashboard. Use when asked to check Solr, a Solr pod, Solr logs, the Solr dashboard or a Sitecore index problem.
mon-model: sonnet
mon-effort: medium
mon-category: Investigation
---

# Solr check (AKS Solr SaaS)

Goal: answer "Is Solr the problem, and what exactly is failing?" with evidence from the pods and the Solr logs.

## How Solr work is split (the standard process)
1. **mon.ai reads with kubectl** (the user's kubeconfig, the same one Lens uses), always pinned to one instance's context and namespace: `solr_instances`, `solr_health`, `solr_logs`, and `solr_kubectl` for any other read (`get`, `describe`, `top`, `events`, `rollout status`). Do every check you can this way before asking the user for anything.
2. **The user does in Lens** what kubectl reads can't: a shell in a pod (disk usage, files), secrets (Solr admin password), editing a resource. Give the exact Lens steps (see *Lens guide* below), with the cluster, namespace and pod filled in, and say what result to send back.
3. **Changes go through `/plan-solr`**: a plan card where the user runs each kubectl step (pod restarts, verify) with ▶ Run, and does the Lens / Solr Admin steps by hand. This skill never changes anything and never claims anything was restarted.

## Input
At least one of:
- A Zendesk ticket number
- A client (code, alias or dw-id prefix) and environment (Prod, PreProd, UAT, Dev...)
- A dw-id (e.g. `cont-sc-xp-104-p1`) or namespace
- The Sitecore symptom or error text, and when it happened (with the customer's time zone)

## Steps
0. **Reuse first.** If a ticket is given, read it with `zendesk_ticket`. Check `past_chats` for "solr" plus the client, and `past_runs` for "solr" (earlier restarts and what happened).

1. **Find the instance** with `solr_instances` (client filter first; list without a filter if the prefix differs from the client code, e.g. Tailspin = `tsp` / `tsx`).
   - dw-id = `<client>-sc-<xp|xm|xmh|mvc>-<Sitecore version, 104 = 10.4>-<env code>[-<suffix>]`.
   - `environment` tells Prod / PreProd / NonProd: a `p`/`p1` code on a NonProd (`-np-`) cluster is **PreProd**. The UK cluster holds Prod and NonProd together.
   - Several instances can fit (e.g. `-lex` / `-tyt` brands, `-admin` copies, `p` and `p2`): pick the one the symptom points to, or ask. Say which one you checked.

2. **Health** with `solr_health`.
   - All Solr and ZooKeeper pods Running and ready, `readyReplicas` = `replicas`?
   - Restarts: when, and why (`OOMKilled` = heap or memory limit too small for the load; `Error` exit 137/143 = killed; recent restart matching the incident time).
   - Memory close to the limit, CPU pinned, warning events (FailedScheduling, Unhealthy probes, evictions, volume errors).

3. **More kubectl reads** with `solr_kubectl`, only those the symptom calls for:
   - Pod not ready / crash-looping: `["describe","pod","<pod>"]` (probe failures, last state, events).
   - Disk / volume: `["get","pvc"]` (size, Bound?) and warning events about volumes. Usage itself needs a pod shell: Lens step *Disk usage*.
   - ZooKeeper (a Helm StatefulSet `<ns>-zookeeper`, pods `<ns>-zookeeper-N`): `["describe","pod","<ns>-zookeeper-0"]`.
   - Spec or limits: `["get","solrcloud","<ns>","-o","yaml"]` (replicas, heap `solrJavaMem`, resources, image tag). Many NonProd instances run **one** Solr and one ZooKeeper pod: say so, it matters for any restart.
   - A restart in progress: `["rollout","status","statefulset/<ns>-solrcloud"]`.
   - Everything in the namespace is deployed by Helm (releases `<ns>-solr`, `<ns>-zookeeper`, `<ns>-limits`, `<ns>-nginx`): spec changes belong in the Helm values / pipeline, not a hand edit.

4. **Logs** with `solr_logs` (ERROR + WARN, window from the symptom; default 24h).
   - Pod restarted since the incident? Read `previous: true` too: the current container's log starts at the restart.
   - Narrow with `grep` on the core (`sitecore_web_index`, `sitecore_master_index`, `sitecore_xdb_index`...), `SolrException`, `OutOfMemory`, `ZooKeeper`, `recovery`, `Timeout`, `No space left`.
   - Startup-only WARNs (Jetty deprecations, "Trusting all certificates") are noise: skip them.

5. **Interpret** (link the Solr evidence to the Sitecore symptom):
   | Solr evidence | Likely Sitecore effect |
   |---|---|
   | `undefined field` / `unknown field` | Schema not populated or out of date for this Sitecore version: run "Populate Solr Managed Schema", then rebuild the index |
   | `Cannot find collection` / `core not found` / `no such core` | Index name or alias in Sitecore config does not match the collection (switch-on-rebuild aliases, `_rebuild` cores) |
   | `OutOfMemoryError`, `OOMKilled`, long GC | Indexing or rebuild fails mid-way, search timeouts; heap or memory limit too small |
   | `ZooKeeper` session expired / `KeeperErrorCode` / leader election | Writes rejected, replicas in recovery: indexing stops, search may serve stale results |
   | `recovery` / `RecoveryStrategy` repeating | A replica cannot catch up: stale or inconsistent results between requests |
   | `No space left on device` / `IOException` on commit | Disk full: commits and rebuilds fail; check usage in Lens, then plan a resize |
   | `maxClauseCount` / `too many boolean clauses` | Large Sitecore queries (many templates / languages) fail |
   | `Timeout` / `Read timed out` / `503` | Sitecore logs "Solr unavailable"; check pod restarts and CPU at that time |
   | No errors, pods healthy | Solr is probably fine: look at Sitecore (CM/CD logs, index config, crawlers, the connection string / credentials) |

6. **Dashboard.** If the user should look at cores, schema, document counts or run a query themselves, call `offer_solr_dashboard` for the instance. Solr asks for its admin sign-in (Basic auth): Lens step *Solr admin password*.

7. **Human check needed?** Only when a kubectl read can't answer it, give the Lens steps (below) as a short numbered list with the real values, and what to send back. Then stop and wait for the result.

## Lens guide (for the user)
Lens reads the same `~/.kube/config`, so the cluster names are the kubectl contexts (`dw-aks-...`). Namespaces are hashes: always give the namespace **and** the dw-id, and tell the user to check the `dw-id` label before doing anything.
- **Open the instance:** Lens → Catalog → Clusters → `<context>` (connect) → Workloads → Pods → namespace filter: `<namespace>`. Check Namespaces → `<namespace>` → label `dw-id = <dw-id>`.
- **Disk usage:** Pods → `<ns>-solrcloud-0` → ⋮ → Shell → `df -h /var/solr/data` and `du -sh /var/solr/data/* | sort -h | tail` (which cores are big). Repeat per Solr pod. Send back the Use% lines.
- **Solr admin password** (for the dashboard): Config → Secrets → `<ns>-solrcloud-security-bootstrap` → key `admin` → eye icon. Use it in the browser only: never paste it in chat, tickets or notes.
- **Pod detail / logs live:** Pods → `<pod>` → Logs (container `solrcloud-node`; tick "previous container" after a crash).
- **Events:** Events view, namespace `<namespace>`, sorted by time.
- **Never in Lens without a plan:** Delete or Restart on a pod / StatefulSet, Edit on the SolrCloud or StatefulSet, Scale. Those go through `/plan-solr`.

## Output
1. **Verdict:** Solr healthy / degraded / down, and whether it explains the Sitecore symptom, with confidence (high / medium / low) and the one check that would confirm it.
2. **Instance:** dw-id, environment, cluster (context) / namespace, Solr version, replicas ready.
3. **Evidence:** pod state and restarts, then the top log messages as a small table (level, count, first / last seen in UTC and Sydney time, core, message).
4. **Lens checks** (only if needed): the numbered Lens steps and what to send back.
5. **Next steps**, narrowest first, each marked *user runs* and, for Prod, *needs client approval* where it affects the customer. Never claim anything was restarted or changed. If a change is needed (restart a pod, resize a disk, change heap or replicas, reload a collection), end with `Next: /plan-solr <dw-id> <what to change> — <why>`.
6. If the customer needs an update, a short holding message in a draft block.
