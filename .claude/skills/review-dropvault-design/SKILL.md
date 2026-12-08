---
name: review-dropvault-design
description: Independently audit DropVault module requirements against the API contract and written acceptance tests before implementation or after a design change.
argument-hint: "[modules and optional brief path]"
context: fork
effort: high
background: false
---

# Review DropVault design

Review the modules named in $ARGUMENTS. Use Offers and Reservations by default. This is a read-only review of the design and test cases.

1. Read the selected requirements, API rows, service boundaries, acceptance criteria, test cases, and open questions in `SPEC.md`. Check the relevant module boundaries in `ARCHITECTURE.md` and follow any referenced cross-module tests and proof cases. If the task supplies an earlier test plan, identify that baseline and compare it separately from the current cases. If a candidate brief is supplied, use its exact required scenarios. When the brief is unavailable, complete the internal review and report that brief coverage is unverified.
2. Trace each requirement to the behavior, API or UI surface, and specific test assertion that verifies it. Check the actor, resource ID, request and response, roles and ownership, state transitions and deadline boundaries, effects on related records, concurrent requests, and failure cases. For event flows, check when events are emitted, who receives them, and whether the test exercises the real trigger and recovery.
3. Compare the contract and the tests in both directions. Flag a requirement with no observable assertion, a test with an outcome the contract leaves ambiguous, or conflicting behavior across sections. Treat requirements from the brief, adopted project choices, optional ideas, and open decisions according to their stated scope. Check proof-test numbers and conditions exactly where applicable.
4. Report findings in priority order with the requirement or brief clause, the file and line, endpoint or state, test ID or coverage gap, and the smallest correction. Include a compact requirement-to-test coverage map and list unresolved product decisions separately. Base conclusions on what the documents show, and label the result as a specification review.

## Final report section

End every report with **API and test discrepancies**. Use a table with these columns: **Endpoint**, **Test ID**, **Test expectation**, **Current API contract**, and **Gap**. For an endpoint with missing coverage, identify the exact request, response, event, or access rule that still needs a test. Distinguish a direct conflict, an unspecified contract detail, and a missing test. If a baseline gap is already covered by a newer test, cite that test and mark it resolved. Keep service-only issues in the earlier findings. If the API and test expectations match, state that in this section.
