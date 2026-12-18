---
name: triage-ticket
description: Triage a Zendesk ticket: summarise where it stands, dig into related tickets (earlier occurrences, follow-ups, same client and system) for what they reveal, give the urgency, then recommend the next actions (reply, or which investigation skill to run) as buttons. Summary only: no draft reply and no investigation. Use when asked to triage, review or catch up on a ticket (Ask AI).
mon-model: haiku
mon-effort: high
mon-category: Tickets & replies
---

# Ticket triage

Input: a ticket number (e.g. `/triage-ticket 10001`). If none is given, use the highest-scoring ticket from my_tickets.

This skill **only summarises and recommends**. Do not draft a reply, do not load other skills, and do not run Cloudflare / Azure / ADO checks: I choose the next step from the buttons, and each one runs its own skill.

1. Load the ticket with `zendesk_ticket` and read the comments (internal notes too).
2. Find related tickets. This is the most valuable part of the triage: earlier tickets usually explain what is going on far better than the current one does.
   - Ticket numbers mentioned anywhere in the ticket (subject, comments, internal notes: "#12345", "follow-up to", "same as", merged or linked tickets).
   - `zendesk_search` for the same organization over the last ~6 months, solved and closed included, using the distinctive words: hostname, product, error text, symptom (e.g. `type:ticket organization:"X" "www.x.com" created>6months`). Try two or three searches with different words before concluding there are none.
   - `past_chats` with the same distinctive words, for how earlier ones were investigated and solved.
3. Dive into the related ones: open up to 4 of the most relevant with `zendesk_ticket` and read them properly, internal notes included. For each, work out what the problem was, what caused it, how it was fixed (or why it was left), who handled it, and how it bears on this ticket: the same issue coming back, a fix that may have regressed, a change that may have caused this, a workaround the customer was given, or a promise made.
4. Reply with:
   - **Summary**: two or three sentences in plain language: what the customer asked and where it stands now.
   - **Urgency**: one word: Urgent / High / Normal / Low. Nothing else on that line.
   - **Related tickets**: the main section. One short paragraph per related ticket, headed `#12345 · subject · status, month`: what happened, the cause and fix, and what it means for this ticket. End with a **What this tells us** line: the pattern or the most likely lead, in one or two sentences. If the searches found nothing relevant, say "No related tickets found" in one line and move on.
5. End with the recommended Next lines (ticket number plus key details). Use what the related tickets taught you: point to the earlier cause or fix in the Next line when it applies.

   Pick from these (1 to 4 lines; only the ones that fit):
   - `/draft-customer-reply` when the customer is waiting on us for an answer, an update or a request for information.
   - `/draft-internal-note` when a colleague needs to pick it up, help, decide or be brought up to speed (handover, escalation, status for the team).
   - `/check-cf-block` when Cloudflare blocks or challenges requests (403 / 1020 / challenge page / 429 from Cloudflare, a Ray ID, "CF is blocking", WAF). Add the hostname / Ray ID / path if known.
   - `/check-afd-block` when Azure Front Door or its WAF blocks requests ("The request is blocked", 403 from Front Door, an `x-azure-ref`). Add the reference / URL if known.
   - `/check-site-health` when a site is slow, down, timing out or returning 5xx, or there may be a traffic spike. Add the site and time window if known. For these tickets only, first call `incident_timeline` once with the ticket number and `host` = the affected site: if Site24x7 saw that site down or Squadcast has an Azure alert for the client around then, say so in one line in the Summary (e.g. "Site24x7: www.x.com down 14:01–14:25 AEST, 'Too many redirects'; Squadcast: CD 5xx alert 13:58") and put the window in the Next action. Don't call it for other tickets.
   - `/investigate-ticket` for any other technical fault (errors, caching, DNS, deployments, App Service, access or configuration), or when it's unclear which area is at fault.
   - `/investigate-root-cause` only when an earlier investigation did not explain the problem, the cause spans several systems, or production is affected with no clear lead.

   If nothing is needed from me (e.g. waiting on the customer and nothing is due), say so and give no Next line.

Example ending (plain lines, not inside a code block):

Next: /check-afd-block 10002 x-azure-ref 20261124T0510Z-17 — 403 "The request is blocked" from Front Door; same rule fired in #9876 (custom rule on /api)
Next: /draft-customer-reply 10002 — customer asked for an update yesterday
