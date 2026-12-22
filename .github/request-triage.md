# Request issue triage

The fork owner applies `triage:request` to an issue. The agent reads the issue body and human follow-ups, not earlier bot outcomes. It cannot run commands, reproduce the issue, or post to GitHub. A separate publisher updates a single triage reply and replaces only the triage outcome:

- `triage:approved`: enough information for a meaningful test. A maintainer still decides whether to request reproduction.
- `triage:rejected`: one or more missing details materially prevent testing. Only those details are requested below the checklist.
- `triage:blocked`: a maintainer decision or private routing is needed. No public comment is posted when inappropriate.

Every assessed checklist uses the same five fields in the [profile's canonical order](agents/issue-triage.agent.md), even for non-container cases. Environment details share one row; a request names only the specific missing inputs. Approval means a meaningful test can start, not that every useful fact is known. For a BCCH behavior bug, missing the affected run's helper version prompts a specific request, not rejection. **Similar reports** always follows the checklist: up to three verified same-fork issues in relevance order, `None found` after a completed search, or an explicit unavailable/not-checked status. A copy of the current issue or an unverified match is not a reason to add an item.

After a valid assessment is published, the request label is removed. Apply it again after new information arrives. If assessment or validation fails, the publisher posts a separate **Triage unavailable** notice with a safe diagnostic code, preserving any previous assessment and outcome labels. Remove and reapply the request to retry; a successful publication clears the notice. If publication itself cannot run, check **Actions → Requested issue triage**. The workflow uses the built-in Actions token for inference, not a PAT. It never requests reproduction or closes the issue.
