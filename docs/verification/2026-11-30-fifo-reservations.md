# FIFO reservation verification — November 30, 2026

This change replaces automatic-save supersession with a shared FIFO reservation queue. No live submission, GitHub write, installed-browser acceptance run, or Windows package build was performed for this change. The tested source is the 2.0.1 implementation committed with this document. December 1 follow-up adds cancellation-history protection across lock/settings changes and same-document navigation; installed-browser acceptance remains pending.

## Contract

- Submit execution capture and toolbar clicks reserve their positions before asynchronous extraction or network work. Capture code and language together; never reread them when the queue advances.
- Automatic reservations wait for their uniquely matching `commitToGitHub` HTTP success. Matching includes code, language, problem, tab and document; the request ID then binds completion. Execution HTTP failure, sync HTTP failure and transport errors cancel immediately.
- No result after 30 seconds from submission capture means cancellation. The exact deadline is exclusive: 29,999ms can succeed, 30,000ms cannot. Late completion never revives cancelled work. Successful upstream sync has a separate bounded extraction period; ready payloads wait without a reservation expiry.
- Concurrent indistinguishable submissions are rejected rather than guessed. Cancelled captures leave bounded code-derived fingerprints to prevent an older late sync claiming a newer identical capture. Exhausted digest safety history disables automatic matching until browser restart or extension reload; toolbar remains usable. History survives settings/lock invalidation, Clear settings, navigation away/back and worker restart; discarded restored captures also contribute history. Only raw solution data and queued tasks are cancelled.
- One publisher processes ready entries in reservation order, skipping cancelled entries. An unchanged tree creates no new commit. Failed uploads do not retry automatically and do not block successors.
- Settings and lock changes invalidate pending work. Document replacement/problem departure cancel affected entries; supported same-problem results transitions can preserve waiting automatic captures. Already-dispatched publication cannot be recalled.
- Trusted session storage retains bounded queue snapshots across worker suspension. Restoration validates settings and unlock generation, exact URL and original document, and rechecks invalidations across asynchronous probes. Expired entries are discarded. A saved `saving` marker has an uncertain remote outcome and is never replayed automatically.

## Automated evidence

November 30 local validation (before the December 1 follow-up): `npm run format`, `npm run check` and `git diff --check` passed. **227 tests: 223 passed, zero failed, four Windows-only packaging tests skipped.** CI workflow execution, installed-browser acceptance and Windows packaging are not established by this local run.

`tests/fifo.test.cjs` checks mixed save orders, reverse automatic completion, overlapping languages, immediate failures, no-op release and expiry against the synthetic Git server. It checks actual branch-visible content and publication order.

`tests/fifo-security.test.cjs` checks matching races, ambiguity, missing language, exact deadline boundaries, late events, worker restoration, document/settings invalidation and cancellation authorization. December 1 regressions additionally cover late matches after Lock/Unlock, repository settings changes, navigation away/back, deferred restoration and repeated invalidations during hashing. `tests/fifo-persistence.test.cjs` ensures cancellation during a settings read cannot checkpoint a removed capture before its safety fingerprint is ready.

`tests/save-integration.test.cjs` connects the actual content and worker listeners to synthetic editor/DOM/browser/network boundaries. It verifies manual create/update/no-op, notes preservation, captured language and the submit → add comment → toolbar scenario.

Existing worker, vault, editor, navigation, GitHub atomicity and release tests remain part of `npm run check`. Supersession assertions were rewritten as FIFO result assertions. Extraction errors now send an authenticated cancellation message, with timeout as fallback if messaging is unavailable.

## Public request-shape evidence

Public NeetCode bundles were inspected as text, not executed, on November 30:

- `main.1d55db0c7b486fd1.js`: Submit uses `executeCodeFunctionHttp({problemId,rawCode,lang})`; Run uses `runCodeFunctionHttp`. The GitHub wrapper sends `commitToGitHub` with the supplied context.
- `1692.79d775db0b84b32e.js`: submitted code and `currentLang` are captured together and passed into the later GitHub context; SQL uses a separate `runSqlFunctionHttp` path not handled by this execution hook.
- `8287.6b9b881276c55d25.js`: GitHub integration passes that context through unchanged.

These observations establish supported fields, not permanent compatibility or live validation of this extension. No shared submission identifier exists in the observed execute payload; identical concurrent signatures therefore fail closed.

## Remaining acceptance checks

- [ ] Real Chrome: submit, add a comment, toolbar click before sync completion; inspect both commits and latest code.
- [ ] Real Chrome: pending submission plus toolbar, then failed/missing sync; check prompt release and fixed timeout feedback.
- [ ] Real Chrome: same-problem results transitions, navigation, lock and settings changes while saves wait.
- [ ] Real Chrome: worker suspension/restart with waiting and ready work, original-document targeting, trusted session storage isolation, and uncertain-publication feedback.
- [ ] Windows CI: run the four platform packaging tests and inspect the generated allowlisted ZIP.
- [ ] GitHub repository settings: enable required CI status checks. Adding a workflow does not configure branch protection.

All tests use synthetic data. No token, PIN, solution text or GitHub response logging was introduced. No new runtime dependency, permission, host permission or packaged file was added.

## December 1 review follow-up

Failure-first synthetic regressions reproduced late pre-lock and pre-navigation syncs claiming a newer identical submission. The fix retains code-derived cancellation fingerprints across credential generations and same-document route changes, including when hashing or worker restoration overlaps cancellation. Every cancelled automatic capture is covered, including requests already associated with a sync. Persistence waits for pending fingerprints; restored history does not depend on the old task settings generation. Task restoration still validates credentials and document identity.

Current project release metadata and packaging examples use 2.0.1. A cross-platform test checks manifest, package and lockfile version consistency. Historical 2.0.0 records remain explicitly historical.

December 1 final local validation: `npm run format`, `npm run check` and `git diff --check` passed. **234 tests: 230 passed, zero failed, four Windows-only packaging tests skipped.** Final correctness and security reviews found no remaining concrete blockers. Installed-browser acceptance, remote CI execution, required branch checks and Windows packaging remain pending.
