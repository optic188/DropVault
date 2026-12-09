---
name: verify-dropvault
description: Check the running DropVault stack, run its four isolated proof tests and report actual stock counts.
---

# Verify DropVault

From the repository root, run the dedicated proof suite with the DropVault stack already running.

```sh
npm run verify
```

The command first checks the running demo API and mock provider health routes. It then runs the four HTTP proofs using isolated standard API and mock-provider processes, per-case PostgreSQL databases and a controlled server clock. The running demo is used for readiness only. The verifier sets `DROPVAULT_PROOF_RUNTIME=1` for proof execution; ordinary Playwright tests use their usual fixtures by default. Use the same `DROPVAULT_API_PORT` and `DROPVAULT_PROVIDER_PORT` values as the running stack. If another embedded PostgreSQL process cannot start, set `DROPVAULT_TEST_DATABASE_URL` to an existing PostgreSQL server with a role allowed to create test databases.

Check the output for these four scenarios:

| ID | Scenario | Passing result |
| --- | --- | --- |
| PF-01 | Send 500 parallel reserve-and-pay attempts against a pooled stock card with 50 units. | Exactly 50 confirmed purchases. Final available, reserved, and sold counts are 0, 0, and 50. |
| PF-02 | Race for the same serial. Separately, have one player with a limit of 2 send 20 parallel requests against sufficient stock. | The serial has one winner and one sale. The player obtains at most 2 units. |
| PF-03 | Deliver the same `succeeded` webhook three times, then deliver a late `failed` event for the same payment. | One confirmed order and one stock deduction. The late event leaves the confirmed order and stock unchanged. |
| PF-04 | Advance the controlled server clock to expire an unpaid reservation. | The units return to stock and another player can reserve them. The test uses no real-time wait. |

Report one short line per executed proof with its ID, PASS or FAIL, and the observed available, reserved, and sold counts. Include both stocks in PF-02 and the failing assertion or partial observations for a failed proof when available. Do not substitute expected counts for missing observations. Report an overall PASS only when all four proofs ran and passed and the command exited successfully.

If the command is missing, the stack is unreachable, or a proof is missing, skipped, duplicated, unexpected or failed, report overall FAIL with the reason and identify the proofs that did not run.
