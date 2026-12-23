# Request issue triage

The fork owner applies `triage:request` to an issue. The agent reads the issue body and human follow-ups, not earlier bot outcomes. It cannot run commands, reproduce the issue, or post to GitHub. A separate publisher updates a single triage reply and replaces only the triage outcome:

- `triage:approved`: enough information for a meaningful test. A maintainer still decides whether to request reproduction.
- `triage:rejected`: one or more missing details materially prevent testing. Only those details are requested below the checklist.
- `triage:blocked`: a maintainer decision or private routing is needed. No public comment is posted when inappropriate.
- `feature request`: the requested capability is clear. This is a category, not approval to build it. It replaces any previous triage outcome and does not trigger reproduction or a fix.

Triage first distinguishes a bug from a feature request or unresolved intent. Bugs retain the five-row checklist, **Similar reports**, and closing request or information status; an approved bug can still request the affected helper version. Features get a short capability/use-case summary and a maintainer decision instead. Ambiguous cases explicitly ask the maintainer which behavior is intended. Relevant checkout help and documentation can clarify a promise, but missing documentation or a source guard is not policy. No classification automatically starts repro.

After a valid assessment is published, the request label is removed. Apply it again after new information arrives. If assessment or validation fails, the publisher posts a separate **Triage unavailable** notice with a safe diagnostic code, preserving any previous assessment and outcome labels. Remove and reapply the request to retry; a successful publication clears the notice. If publication itself cannot run, check **Actions → Requested issue triage**. The workflow uses the built-in Actions token for inference, not a PAT. It never requests reproduction or closes the issue.
