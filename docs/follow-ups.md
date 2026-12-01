# Follow-up tracker

Updated December 1, 2026. Open entries record decisions or verification still needed; they are not confirmed defects unless stated.

| ID | Finding | Status | Next step |
| --- | --- | --- | --- |
| DATE-001 | `created:` and commit-message dates use UTC. Evening saves in New York can therefore have the following calendar date. | Open preference decision; current behavior is documented and unchanged. | Decide whether dates should follow the device's local timezone. If changed, cover both sides of local midnight and UTC midnight in tests and update the README. Preserve existing Markdown creation dates. |
| REF-001 | Slash-containing default branches, such as `solutions/practice`, were encoded as `heads/solutions%2Fpractice`, a form GitHub does not document. | Resolved. The code encodes each branch segment separately. The user confirmed a successful live save on November 29. | See the [browser verification checklist](verification/2026-11-24-save-correctness.md). |
| RELOAD-001 | Retained tabs may have an invalidated receiver after an extension reload; a locked vault also prevented notification recovery. | Recovery/registration code fixed and covered synthetically; real Chrome reload checks pending. | Test both toolbar and automatic recovery with the vault locked and unlocked, without refreshing the problem tab. |
| CHROME-001 | The old installation floor excluded Chrome 156. | Minimum lowered to 156; provider/OS compatibility on 156 is unverified. | Complete the [browser support checklist](verification/2026-11-29-browser-support.md). Keep Chrome 157 evidence labeled historical. |
| AUTO-001 | Automatic create was observed on November 27; updates, no-ops, overlaps and later race fixes lack equivalent live evidence. | Partly verified; remaining scenarios pending. | Use the split [save checklist](verification/2026-11-24-save-correctness.md); do not check grouped scenarios from one successful create. |
| STORAGE-001 | Trusted storage restrictions are covered by tests but not verified in actual page/content-script contexts. | Live verification pending. | Verify denial before/after worker restart without printing storage values. |
| CATEGORY-001 | System Design category detection and additional language/legacy-folder scenarios need real-site evidence. | Live verification pending. | Record exact problem routes/labels and resulting paths using disposable data. |
| RELEASE-001 | Sized icons and the 12-file release allowlist are implemented; Windows ZIP execution is not verified on this host. | Four Windows-only tests and release packaging pending. | On Windows run checks, then packaging and root-entry inspection. Browser/store icon rendering also remains pending. |

## Resolved feedback issue

Commit `ca0295a` adds a fixed toast when the content script rejects an automatic save because its expected URL differs from the current URL, including query-only changes:

> The page changed before the automatic save arrived. Click the extension again to save this problem.

The regression is in `tests/content-integration.test.cjs`. This covers a message that reaches the content script. The November 27 investigation subsequently observed real submission URL/loading transitions and a successful automatic create. Supported same-problem capture rebinding is now implemented; rejected captures can still be cancelled before a message arrives. Later timing changes and broader navigation cases remain pending in the [current checklist](verification/2026-11-24-save-correctness.md).

November 29 fixes also add blocked-save notification recovery, runtime-object receiver registration, accurate manual error text, settings actions only for configuration/unlock issues, and one final empty-editor toast. These have automated coverage; live checks are pending.

Final-review ticket follow-up: automatic tickets now carry their submission sequence and are checked during upload preparation and before publication. Synthetic regressions reproduce and prevent an older delayed upload replacing a newer solution. An already-dispatched publication cannot be undone; real overlapping-submission verification remains pending.

Final-review Options follow-up: native exceptions are no longer trusted based on their `code` property. Only fixed messages from the worker response path or locally defined transport failures are tagged for display. Native enrollment/unlock errors, local code impersonation and malformed/transport replies have regression coverage; actual provider-failure/browser verification remains pending.

## FIFO policy update — November 30

The superseded-ticket notes above describe the earlier policy. [FIFO reservations](verification/2026-11-30-fifo-reservations.md) now preserve both valid snapshots in request order, with immediate failure cancellation and a 30-second missing-sync fallback. Matching includes captured language and rejects ambiguous submissions. Queue restoration and connected-handler coverage are automated; current installed-browser acceptance, Windows packaging execution and required GitHub status-check configuration remain pending.

December 1 review follow-up: code-derived cancellation fingerprints now survive Lock/Unlock, settings changes, navigation away/back and worker restart so an old sync cannot claim a newer identical submission. Regression cases include adjacent distinguishable/new-document saves. Current release metadata targets 2.0.1; browser acceptance remains pending.
