---
name: yangbingyibot-discord-ask-e2e
description: Run the production Discord `/ask` end-to-end check for yangbingyibot using locally configured Discord and source-spreadsheet URLs with the user's Chrome session. Use when the post-merge plan selects Discord, when verifying Discord interaction handling, or when the user asks to test `/ask`, the Discord bot, or the deployed Worker end to end.
---

# Yangbingyibot Discord `/ask` E2E

Use the Chrome control skill (Codex's Chrome skill, or Claude in Chrome in
Claude Code) and the user's authenticated Discord session to exercise the real
slash-command path:

Discord client → signed Interaction → production Cloudflare Worker → Answer
Question Workflow → configured LLM and Google Sheets → Discord response.

This is the production E2E check. Do not replace it with a fabricated
Interaction POST, a plain Discord message, a bot-token command invocation, or a
Discord user-token/internal API call.

## Verification owner

The parent delegates this workflow to a `gpt-6-luna` sub-agent with reasoning
effort `medium`, then reviews its evidence and reports the outcome. If you are
already that verifier, execute the check yourself rather than delegating again.

Pass the verifier the approved scope, target revision, this skill, the local
configuration path and any submission or login-handoff record. For a release,
the parent supplies the live version after the guarded deploy succeeds.
Only that verifier owns the browser preparation and single submission for the
check. The parent must not send a parallel check. Report login or other blockers
to the parent, reusing an existing user prompt instead of asking again. Preserve
the standing-authorization limits below.

## Standing authorization

A user-approved release workflow, or an explicit request to run this E2E,
authorizes one `/ask` check in the locally configured `#test` channel. Do not
ask for an additional confirmation merely to submit that check. Announce the
channel, command, and question, verify them immediately before sending, then
submit once.

This authorization covers the authenticated account and expected server/channel
in the local configuration, using a safe source-derived question as described
below (or a user-supplied question within the same limits). Do not change the
configuration to expand the destination. If the destination differs, the
question would disclose sensitive content, or an additional submission is
needed, stop and obtain specific authorization for that action. Preserve any
narrower instruction from the user, such as preparing without sending.

Use the same ignored `.agents/local/discord-ask-checks.jsonl` beside the local
configuration across handoffs and worktrees. Check for an existing submission
for this release or explicit check before preparing and again before sending. A
pending, failed, or timed-out submission is not permission to retry. Record the
submission time, release version, and outcome so a later session can avoid a
duplicate. Merge, deployment, rollback, spreadsheet edits, and other external
writes require their own authorization.

## Local configuration

Read `.agents/local/yangbingyibot-discord-ask-e2e.json` from the repository
root (use the parent-supplied absolute path in a linked worktree). Git ignores
`.agents/local/`. Never commit this file. It contains these fields.

```json
{
  "discordChannelUrl": "configured locally",
  "sourceSpreadsheetUrl": "configured locally",
  "expectedDiscordServer": "configured locally",
  "expectedDiscordChannel": "configured locally"
}
```

Do not print the configuration contents or include either URL in responses,
logs, patches, commits, or pull-request text. If the file or a required field is
missing, stop and ask the user to configure it locally.

## Prepare once (read-only)

For an approved release that needs Discord, start during `main` CI. For a
standalone E2E request, proceed directly through both phases. Keep the same
verifier, tabs and expected facts across phases. Never send during preparation.

1. Follow the Chrome control skill, load the configuration and connect to the
   user's Chrome session named `🧪 Discord /ask E2E`.
2. Reacquire the recorded agent-created E2E tab from the current tab inventory
   or open `discordChannelUrl` in a new tab. Use other live Discord tabs only
   at the user's request. Verify the intended account, visible server and
   channel against configuration, and an empty composer. For reuse, confirm a
   fresh read-only server operation succeeds. A cached view is insufficient.
3. A new tab can request login while the recorded tab still works. If neither
   is usable, stop before credential entry and hand off login to the user via
   the parent. Reuse any pending handoff. Never copy cookies or tokens.
4. Use the user's question if supplied and look up only missing expected facts.
   Otherwise read `sourceSpreadsheetUrl` once in authenticated Chrome, preferring
   a read-only export or a small visible range in Sheets. Never edit it. Pick
   a safe row with a member name, nickname and origin, preferring a nickname
   absent from recent visible messages. No history search is needed. Skip
   missing, error, sensitive, sexual or derogatory content. Ask for the name
   and origin in one concise Japanese sentence. Record both expected facts
   before sending.
5. Stop if no safe, verifiable case is available. No fixed fallback, secrets,
   credentials, personal data or production diagnostics in questions.

## Submit once and verify

1. For a release, wait for the parent's confirmation of the successful guarded
   deployment of the intended revision and its live version. Cancel if the
   release failed, rolled back or was superseded. Resume the prepared tab.
2. Enter `/ask` and select the `sushanshan` command with option description
   `Ask 433 a question`. Fill the `question` option. Announce the exact
   channel, command and question. Apply the standing authorization above.
3. Stop if the record already shows an attempt for this release or check.
   Otherwise append a pending entry with the check ID, revision,
   version, time and browser/tab IDs before sending. Immediately verify the
   intended account, server, channel, application, command and question, then
   press Enter once. Keep only local check metadata in the record, never
   source data, URLs, questions, answers or credentials.
4. Confirm the new question appears. Watch its associated `sushanshan`
   response with a targeted DOM check. Stop on a final answer or explicit
   error. The 60 seconds from submission are a ceiling. Progress edits and
   older replies do not count.
   - **PASS** requires a non-empty final answer matching the expected facts
     with no Discord timeout.
   - **FAIL — interaction timeout** if Discord shows
     `アプリケーションが応答しませんでした`.
   - **FAIL — response error** for an explicit error or no answer by the deadline.
   - **FAIL — answer mismatch** for a final answer missing or contradicting
     the expected facts.
5. Append the outcome with check ID, submission time, revision, version and tab IDs.
   Report channel, question, result, visible answer or error and timestamp.
   Omit configured URLs. As the last browser action, keep a completed result
   tab as `deliverable` or an unfinished tab as `handoff`.

## Failure handling

- Do not automatically resend the command; a late workflow may still complete,
  and a retry can duplicate production work.
- Record the visible Discord error and approximate submission time for log
  correlation.
- Include the browser/tab handoff in the local check record so another verifier
  can discover and revalidate the same E2E tab without creating a new login flow.
- Treat `アプリケーションが応答しませんでした` as evidence that Discord did
  not receive the initial Interaction response in time. It does not by itself
  prove that the Worker received nothing or that downstream processing never
  started.
- When diagnosis is in scope, correlate the timestamp with Cloudflare Worker
  and Workflow logs using read-only checks. Distinguish network/sandbox errors
  from authentication errors and never expose secrets.
- Ask before any production write outside the authorized E2E, including
  rollback, redeploy, spreadsheet edits, or destructive recovery.
