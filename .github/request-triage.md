# Request issue triage

The fork owner applies `triage:request` to an issue. The agent reads the issue body and human follow-ups, not earlier bot outcomes. It cannot run commands, reproduce the issue, or post to GitHub. A separate publisher updates a single triage reply and replaces only the triage outcome:

- `triage:approved`: enough information for a meaningful test. A maintainer still decides whether to request reproduction.
- `triage:rejected`: one or more missing details materially prevent testing. The comment asks for the needed information, notifies nobody of a “rejection,” and does not ask the reporter to upgrade by default.
- `triage:blocked`: a maintainer decision or private routing is needed. No public comment is posted when inappropriate.

After publication, the request label is removed. Apply it again after new information arrives. If infrastructure, authentication or report validation fails, check **Actions → Requested issue triage**; failure is not a decision, and the request can be removed and reapplied to retry. The workflow uses the built-in Actions token for inference, not a PAT. It never requests reproduction or closes the issue.
