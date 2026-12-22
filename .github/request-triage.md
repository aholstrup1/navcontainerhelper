# Request issue triage

The fork owner applies `triage:request` to an issue. The agent reads the issue body and human follow-ups, not earlier bot outcomes. It cannot run commands, reproduce the issue, or post to GitHub. A separate publisher updates a single triage reply and replaces only the triage outcome:

- `triage:approved`: enough information for a meaningful test. A maintainer still decides whether to request reproduction.
- `triage:rejected`: one or more missing details materially prevent testing. Only those details are requested below the checklist.
- `triage:blocked`: a maintainer decision or private routing is needed. No public comment is posted when inappropriate.

Checklist rows show only an icon and an issue-specific field name. Approval means a meaningful test can start, not that every useful fact is known. For a BCCH behavior bug, missing the affected run's helper version prompts a specific request, not rejection. The checklist ends with the actionable requests, or with an information-status confirmation if there are none.

After publication, the request label is removed. Apply it again after new information arrives. If infrastructure, authentication or report validation fails, check **Actions → Requested issue triage**; failure is not a decision, and the request can be removed and reapplied to retry. The workflow uses the built-in Actions token for inference, not a PAT. It never requests reproduction or closes the issue.
