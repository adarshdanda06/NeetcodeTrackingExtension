# Project documentation

Latest verification: [November 29 release-preparation notes](releases/2.0.0.md): **181 tests passed, 4 Windows-only tests skipped**, with formatting and lint passing. Browser and Windows-only verification remain pending for these latest changes. The [reconciled checklist](verification/2026-11-24-save-correctness.md) separates historical November 27 evidence from unperformed current checks.

| Document | Scope | Status |
| --- | --- | --- |
| [Draft 2.0.0 release notes](releases/2.0.0.md) | Release-preparation fixes, limitations and Windows procedure | Unpublished; browser and Windows package acceptance pending |
| [Browser support policy](verification/2026-11-29-browser-support.md) | Chrome 156 installation target, API requirements and verified-provider distinction | 156 verification pending; historical Windows Hello/157 evidence retained |
| [Automatic-save trigger investigation](verification/2026-11-27-automatic-trigger.md) | Status-call filtering, SPA loading events, document binding and local-change reviews | 173 tests passed; earlier live automatic save verified in commit ae08ce4 |
| [Monaco editor adapter](verification/2026-11-27-monaco-adapter.md) | Discover the loaded editor without fixed module IDs; select the visible editable model | Real Chrome reader and subsequent manual-save checks passed |
| [Editor failure diagnostics](verification/2026-11-24-editor-diagnostics.md) | Fixed error codes for editor reads and manual-save reporting | Initial 151 tests passed; subsequent browser investigation identified and fixed the reader failure |
| [Secure extension settings plan](plans/2026-11-23-secure-extension-settings.md) | Settings page, encrypted local token with PIN-assisted passkey unlock, background GitHub requests, migration, and verification | Implemented; automated checks passed; live verification pending |
| [Verification evidence](verification/secure-extension-settings.md) | Test results, batch reviews, compatibility and remaining live checks | Current checks: 181 passed, 4 Windows-only skipped; historical live evidence retained |
| [Save-correctness follow-up](verification/2026-11-24-save-correctness.md) | No-op saves, automatic reconnection, title deduplication and current browser checklist | Specific historical checks marked complete; remaining current scenarios individually pending |
| [Follow-up tracker](follow-ups.md) | Date preference, browser/recovery/storage/capture/category checks and Windows release work | Tracker refreshed November 29; code fixes separated from pending verification |
| [Security and code review](verification/2026-11-23-security-review.md) | Bugs, vulnerability review, fixes, and Chrome Web Store release gates | Two reproduced bugs fixed and re-reviewed; submission checks remain |

The linked plan is the authoritative active plan for this scope. Installation and usage instructions remain in the [project README](../README.md).
