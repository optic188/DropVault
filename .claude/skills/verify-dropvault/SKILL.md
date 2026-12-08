---
name: verify-dropvault
description: Run the four DropVault proof tests against the running stack and report pass or fail with stock counts.
---

# Verify DropVault

From the repository root, run the dedicated proof suite against the already running DropVault stack. Use the configured stack URL and isolated test fixtures.

```sh
npm run verify
```

Check the output for these four scenarios:

| ID | Scenario | Passing result |
| --- | --- | --- |
| PF-01 | Send 500 parallel reserve-and-pay attempts against a pooled stock card with 50 units. | Exactly 50 confirmed purchases. Final available, reserved, and sold counts are 0, 0, and 50. |
| PF-02 | Race for the same serial. Separately, have one player with a limit of 2 send 20 parallel requests against sufficient stock. | The serial has one winner and one sale. The player obtains at most 2 units. |
| PF-03 | Deliver the same `succeeded` webhook three times, then deliver a late `failed` event for the same payment. | One confirmed order and one stock deduction. The late event leaves the confirmed order and stock unchanged. |
| PF-04 | Advance the controlled server clock to expire an unpaid reservation. | The units return to stock and another player can reserve them. The test uses no real-time wait. |

Report one short line per executed proof with its ID, PASS or FAIL, and the observed available, reserved, and sold counts. Include the failing assertion for a failed proof. Report an overall PASS only when all four proofs ran and passed and the command exited successfully.

If the command is missing, the stack is unreachable, or a proof is skipped, report overall FAIL with the reason and identify the proofs that did not run.
