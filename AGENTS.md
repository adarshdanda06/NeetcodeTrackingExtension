# Agent instructions

NeetCode Tracking 2.0 is a Manifest V3 Chrome extension that saves NeetCode solutions to the user's GitHub repository. Read [README.md](README.md) for setup, behavior and the Development section; this file only adds rules for automated changes.

## Before you finish

- Run `npm run format`, then `npm run check` (Prettier check, ESLint, tests). Both must pass.
- Add or update a test in `tests/` for every behavior change. Use synthetic tokens and data only; never a real token, PIN or private repository content.
- Keep layout-only changes out of logic commits. If you add a formatting-only commit, list its hash in `.git-blame-ignore-revs`.
- Commit titles are imperative and sentence case, with no `feat:`-style prefixes. Bodies explain why and how the change was verified.

## Regression protection

- Before changing behavior, identify the affected user workflows, runtime messages and trust boundaries. Review interactions with both manual and automatic saves, navigation, lock/unlock, settings changes and worker restart when relevant.
- For a defect, first reproduce the failure with a synthetic regression test that fails on the old behavior. Test the observable result and important adjacent workflows; avoid assertions that only mirror implementation details. Changes spanning content and worker messages need coverage that connects the real handlers, not only independent mocks of each side.
- Preserve save ordering: reserve automatic saves when execution submissions are captured and manual saves at the toolbar event. Keep each reservation's code and language immutable. Automatic saves wait for their matching successful `commitToGitHub` response; known failure cancels immediately, and missing results expire 30 seconds after submission start. Later ready entries wait in FIFO order. Reject ambiguous associations, never revive cancelled or expired entries, and invalidate pending work on lock or settings changes. Preserve bounded, document-scoped cancellation fingerprints across lock/settings changes, same-document navigation and worker restart; credentials changing must not erase late-match protection. Add ordering and failure regressions when touching this lifecycle.
- Preserve security and data invariants: credentials stay in trusted extension contexts; rejected or stale actions cannot publish; changed files publish together without forcing the branch; existing problem notes remain intact; unchanged saves create no commit. Exercise relevant invariants when changing extraction, queueing, GitHub or settings behavior.
- Keep automated results separate from browser evidence. For browser/API/provider integration changes, record the exact revision, Chrome/OS/provider and outcomes in `docs/verification/`, or explicitly record the live checks still pending. A passing Node mock is not proof of browser storage isolation, passkey compatibility or reload recovery.
- CI runs `npm ci` and `npm run check` on Linux and Windows, including Windows packaging tests, then builds an allowlisted release ZIP for inspection. Keep these checks passing. Required status checks are configured separately in GitHub repository settings; do not claim branch protection is enforced merely because the workflow exists.

## Code structure

- No build step and no runtime dependencies. Extension files are classic scripts, not ES modules: `background.js` loads `vault-crypto.js` with `importScripts`, and the test harness reads top-level names from a Node VM. Keep top-level declarations that tests use.
- Prettier and ESLint enforce style; don't hand-format against them or disable rules inline without a comment explaining why.

## Security rules (not enforced by tooling)

- Only `background.js` handles the token, the vault and GitHub requests. `content-script.js` must never receive the token, its key or a GitHub URL; `tests/manifest.test.cjs` checks part of this.
- Every new runtime message type must be added to the sender checks in `background.js` (`isOptionsSender` for the Options page, `isProblemSender` for NeetCode problem pages).
- Show users only fixed, predefined messages (worker errors come from `ERROR_MESSAGES` in `background.js`); never surface raw browser, network or GitHub errors. Do not log tokens, unlock material, solution code or GitHub responses.
- Do not add permissions, host permissions or remote code without updating the README permissions table and `PRIVACY.md`.
- Release packages contain only the allowlisted files listed in the README. Never read or package `config.js`, `.env` or browser profiles.
