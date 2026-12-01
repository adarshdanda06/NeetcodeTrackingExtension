# Save-correctness verification follow-up

Started November 24, 2026; reconciled November 29, 2026.

Current release target as of December 1: [2.0.1](../releases/2.0.1.md). Results below remain dated evidence for the earlier checkout; current FIFO verification is recorded [separately](2026-11-30-fifo-reservations.md).

Current automated result: `npm run format`, then `npm run check` — **192 tests: 188 passed, 0 failed, 4 Windows-only packaging tests skipped**. Prettier, ESLint and `git diff --check` passed. No new live browser or Windows packaging verification was performed during the November 29 changes.

## Recorded live evidence

- [x] **Slash-containing default branch:** the user confirmed on November 30 that a live save to a slash-containing default branch worked on November 29. This records the user-reported result.

Checked entries below identify the particular observations recorded on November 27. They do not certify later code changes, a new Chrome version or every related scenario. The [automatic-trigger investigation](2026-11-27-automatic-trigger.md) and [Monaco-adapter notes](2026-11-27-monaco-adapter.md) preserve the original details.

- [x] **Manual file accuracy:** user reported passing the file-accuracy check on November 27. This is user-confirmed evidence, not a new independent inspection.
- [x] **Manual repeat/update saves:** user reported passing repeat/update checks on November 27. This does not establish that unchanged automatic saves create no extra commit.
- [x] **Production restart/unlock:** user reported passing the Chrome restart/unlock check on November 27. The previously recorded Windows Hello/Chrome 157 compatibility evidence is separate from the new, unverified Chrome 156 target.
- [x] **Editor-panel selection:** user reported the manual panel-selection check passed on November 27.
- [x] **Production editor reader:** the packaged reader succeeded against the open page in real Chrome, returning metadata for Python, 21 lines and 463 characters. This was not a long/scrolled-code test.
- [x] **Automatic create:** a real extension commit, [ae08ce4](https://github.com/Mazharul-Hossain/neetcode-submissions-r8yxpmr9/commit/ae08ce4bd754aa49726414e01804813b89892dbf), was observed after NeetCode's own sync. Both solution and Markdown paths were present. Later November 28 timing fixes and November 29 recovery changes have automated evidence only.
- [x] **Submission transition diagnosis:** metadata tracing observed a numeric `submissionIndex` change and Chrome loading signals from same-document History API activity. The failure and subsequent successful automatic create are documented. This verifies the observed sequence, not every possible navigation race.

## Current automated coverage

- Automatic upload tickets now bind the captured submission sequence. Superseded tickets are rejected before GitHub access; an older in-progress save rechecks across preparation requests and before ref publication. Regressions cover delayed uploads after a newer save, supersession during preparation, tab/manual isolation, failed newer syncs and a newer sync arriving during an already-sent PATCH. A publication already dispatched cannot be recalled or reported as cancelled after it succeeds. Real overlapping-submission verification remains pending.

- Content-dependent synthetic tree hashes exercise identical-tree no-op detection. No commit/ref update is created when nothing changes; missing Markdown still creates a commit.
- Skipped description-only and unchanged-code saves return an explicit unchanged result and display `Already saved, nothing to update.`.
- Automatic triggers share bounded, document-targeted receiver recovery. A locked/disconnected document is recovered best-effort before the unlock warning; no editor extraction, upload ticket or GitHub request is permitted for that blocked save.
- Registration is keyed by runtime-object identity, with one receiver per runtime and best-effort cleanup of an invalidated predecessor. Synthetic tests cover replacement runtimes with the same extension ID. Real Chrome reload behavior is still pending.
- Options trusts fixed messages only from the worker-response path or predefined local transport failures. Native credential exceptions, including numeric-code `InvalidStateError` and `NotSupportedError`, use fixed fallbacks. Enrollment/unlock, forged local codes, malformed replies and transport regressions pass; real provider-failure/browser verification remains pending.
- Manual route/settings/storage/sender failures use accurate predefined messages. Only configuration/unlock errors offer the settings action. Empty-editor saves show one final result notification.
- A stale message reaching the content script gets a fixed retry toast. Captures rejected earlier may never reach a receiver. Supported same-problem Question/Submissions transitions can rebind a capture; other route changes and replacement documents remain guarded. Fresh tickets/delivery still bind the exact resulting URL and document.
- Generated Markdown skips the selected title and preserves other headings. Complete editor capture, nested lists, explicit KaTeX math, language mapping, legacy-folder matching and diagram handling have synthetic coverage.
- Sized icons pass PNG dimension checks. Release allowlist consistency runs cross-platform; ZIP execution tests remain Windows-only.

## Pending browser and Windows verification

Record the actual extension commit, Chrome/OS/provider versions, pass/fail and observations. Use a disposable initialized repository and synthetic solutions. Do not place tokens, PINs, private code or storage values in evidence. None of these boxes was completed by the November 29 implementation work.

- [ ] **Automatic update:** edit a synthetic solution, submit and let NeetCode sync. Verify one extension update commit, correct captured language/code, and preserved Markdown notes/date. Separate NeetCode's own commits from extension commits.
- [ ] **Automatic and toolbar no-change saves:** resubmit unchanged code, then toolbar-save it. Verify no additional extension commit and the already-saved message. Also verify an empty editor with existing Markdown writes nothing.
- [ ] **Overlapping submissions and final timing changes:** exercise rapid submissions and supported Question/Submissions transitions against the current revision; verify the intended submission is saved once. The successful earlier create does not certify later race fixes.
- [ ] **Open-tab reload recovery, unlocked:** retain an edited problem tab, reload the extension, unlock and trigger automatic sync without refreshing the page or clicking the toolbar first. Separately repeat for toolbar recovery. Confirm editor contents remain and delivery happens once.
- [ ] **Open-tab reload recovery, locked:** reload while retaining the problem tab, submit before unlocking, and confirm the unlock warning appears without a GitHub write. Unlock and explicitly retry. If site access prevents recovery, confirm the save stays blocked; notification recovery is best effort.
- [ ] **Chrome 156 compatibility:** complete enrollment, production browser restart/unlock, manual/automatic saves and recovery on the target provider/OS. See the [browser support policy](2026-11-29-browser-support.md). Earlier Chrome 157 evidence does not check this box.
- [ ] **Page and content-script storage isolation:** verify ordinary page code cannot access the extension's credential storage and isolated content-script local/session requests are denied, including after worker restart. Record only pass/fail, never returned values. Mocked access-level calls are not proof of Chrome enforcement.
- [ ] **Current submission routes:** verify supported numeric history-index transitions still save on the current revision. Check question/history paths, other query changes, fragments and actual document reloads; unrelated changes must cancel safely. Same-document loading alone now revokes tickets but preserves captures. Do not restore the obsolete rule that all loading signals discard submissions.
- [ ] **Long/scrolled code, Markdown and diagrams:** save a long synthetic Python solution after scrolling, inspect off-screen lines and indentation, and verify one Markdown title plus any diagrams. Use new/disposable Markdown because existing files are preserved. The earlier 21-line reader observation and user file-accuracy report do not establish this entire scenario.
- [ ] **System Design category:** save a real System Design problem and verify `System Design/`. Record the route if detection falls back to `Data Structures & Algorithms`.
- [ ] **Additional language labels:** verify the exact labels and extensions for each language intended to be supported in the release. Preserve earlier tested-language evidence without extrapolating it to every label.
- [ ] **Folders from earlier versions:** create a disposable old-style folder for a title containing ` - ` or `:`, save that problem, and verify no duplicate folder is created.
- [ ] **Notification rendering:** confirm route/storage failures, actionable unlock/settings buttons and one empty-editor result look correct in real Chrome. Asset PNG inspection does not establish toolbar/store rendering.
- [ ] **Windows tests and release ZIP:** on Windows, run `npm run format`, `npm run check` (including the four packaging tests), then `npm run release`. Inspect exactly the 12 allowlisted root entries, all four icon PNGs and matching manifest version. No current Windows ZIP has been built or verified in this pass.

## Date policy

Creation dates and commit-message dates remain UTC. Evening saves in New York can therefore use the following calendar date. This is an open preference decision, not an unreported date-conversion change. See the [follow-up tracker](../follow-ups.md) and [draft release notes](../releases/2.0.1.md) for outstanding limitations.
