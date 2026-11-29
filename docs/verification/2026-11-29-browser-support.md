# Browser support policy

Updated November 29, 2026.

The minimum installation version is **Chrome 156**. This is the release compatibility target, chosen to include Extended Stable users rather than to imply that the code requires a Chrome 156-specific API. End-to-end verification on Chrome 156 remains **pending**; lowering the manifest floor does not establish a successful passkey or save test.

The previous Chrome 157 floor reflected the tested browser, not an identified feature dependency. Windows Hello PIN was verified on Chrome 157 for Windows ARM64; keep that historical evidence separate from the installation requirement. Do not claim that every managed browser or passkey provider supports this extension.

## Capability requirements

| Capability | Evidence and policy |
| --- | --- |
| Document-targeted messages and injection | Chrome documents `tabs.sendMessage` document IDs and `scripting` document targets from Chrome 106. Keep document binding; no fallback to an unbound page is planned. [Messaging](https://developer.chrome.com/docs/extensions/reference/api/tabs#method-sendMessage), [injection](https://developer.chrome.com/docs/extensions/reference/api/scripting#type-InjectionTarget). |
| Trusted local/session storage access | Chrome documents storage access levels and session storage from Chrome 102. Keep `TRUSTED_CONTEXTS` enforcement and fail closed if initialization fails. [Storage API](https://developer.chrome.com/docs/extensions/reference/api/storage). |
| WebAuthn PRF and user verification | A compatible provider and OS are required in addition to the browser version. Existing enrollment/unlock checks require PRF output and fail safely when unavailable; encrypted storage has no plaintext fallback. Verification on 157 does not prove compatibility on 156 or another provider. |
| Editor and save integration | Browser API availability alone does not establish NeetCode's current editor integration, automatic capture or real GitHub save behavior. Verify these on the intended browser/OS/provider combination. |

## Pending release verification

- [ ] On Chrome 156, enroll with the intended provider, save encrypted settings, unlock and test connection.
- [ ] Fully restart Chrome 156, unlock without re-entering the token and perform a real toolbar save.
- [ ] Verify automatic create/update/no-change saves, reload recovery and trusted-storage isolation on the target browser.
- [ ] Confirm an unsupported PRF/provider combination fails with a fixed message and leaves no plaintext credential persistence.

Run the supported current Stable checks as well. Record actual Chrome/OS/provider versions and outcomes. This policy does not promise support for every historical version that exposes the individual APIs.
