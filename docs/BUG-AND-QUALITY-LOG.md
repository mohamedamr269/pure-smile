# Bug and quality log

This is a consolidated register of findings visible in the historical Milo/n8n report dated 12 November 2026 and the repository's current acceptance documentation. The historical findings are **not** asserted to remain open or to be fixed: each needs regression verification against the exact submission commit. No booking references, patient contact data, OTPs, workflow IDs, execution IDs, or private links are reproduced here.

## Historical findings requiring a current disposition

| ID | Finding recorded in the historical report | Severity | Current status | Proposed resolution / closure evidence |
|---|---|---|---|---|
| Q-01 | Selected Cairo-local booking time was sent/stored with a two-hour shift | Release blocker | Not retested on submission commit | Pass exact returned UTC slot through booking; regression verifies selected Cairo time equals persisted/displayed time after create and lookup |
| Q-02 | Multi-service total was calculated incorrectly by the assistant | High | Not retested | Calculate only the selected service slugs and use the server quote; verify a known-price scenario against the accepted total |
| Q-03 | Assistant stated a cancellation/change policy not present in clinic FAQs | High | Not retested | Ground responses in clinic data; when the policy is absent, say so and hand off to staff |
| Q-04 | Out-of-range availability result was described as an empty schedule | Medium | Not retested | Handle machine error codes distinctly; regression checks `out_of_range` versus a valid empty result |
| Q-05 | Invalid booking reference / failed verification handling and action sequencing were unclear | High | Not retested | Exercise request, wrong code, retry limits, consent, and correct-code paths in one persistent session; assert no protected action without valid verification |
| Q-06 | Service catalog answer omitted an item and used disallowed formatting | Medium | Not retested | Compare reply against the current catalog snapshot and enforce the approved response format |
| Q-07 | Reschedule notification could show a blank management link; provider `PENDING` was not delivery proof | High | Not retested | Omit an absent link and distinguish queued, sent, and provider-confirmed delivery states |
| Q-08 | Agent relied on stale MCP tool descriptions; draft and published workflow differed | High | Deployment status unknown | Publish the reviewed tool descriptions, record the active revision, then run acceptance cases against that revision |

## Disposition process

1. Reproduce each applicable case in an isolated environment with outbound patient messaging disabled unless explicitly included in an approved test.
2. Record exact commit, environment, date/time, case, expected and actual outcome, evidence location, and linked issue/PR.
3. Set status to `Open`, `Fixed—awaiting retest`, `Verified fixed`, `Not reproducible`, or `Out of scope`, with reviewer and date.
4. Redact contact details, appointment references, OTPs, bearer tokens, webhook URLs, workflow identifiers, and execution identifiers from public evidence.
5. Add newly discovered release defects to the same table; do not call a finding fixed because code changed without a passing regression result.

## Final release disposition

| Submission commit | Test run date | Findings verified fixed | Open / accepted limitations | Reviewer |
|---|---|---|---|---|
| To be filled for the release | Not recorded | Not recorded | Not recorded | Not recorded |
