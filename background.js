/*
 * Project tree (root -> file -> responsibilities):
 * NeetcodeTrackingExtension/
 * `-- background.js (Manifest V3 service worker; registered by manifest.json)
 *     |-- settings/vault: trusted storage, PIN proof validation and session lifecycle
 *     |-- GitHub: bounded, serialized Contents API requests and safe results
 *     |-- onBeforeRequest: capture submitted code and problem ID per tab
 *     |-- onCompleted: send CODE_DATA after NeetCode's GitHub request completes
 *     `-- action.onClicked: send MANUAL_TRIGGER to content-script.js
 *
 * Purpose: own encrypted settings, PIN-unlock proofs, trusted session storage,
 * atomic GitHub saves and save triggers. Content scripts only extract page data.
 *
 * Agent skills: no additional Codex skill required. Relevant knowledge: Chrome
 * extension service-worker lifecycle, webRequest events, and tab messaging.
 */

importScripts('vault-crypto.js');

const SETTINGS_KEY = 'githubSettingsV2';
const SESSION_KEY = 'githubVaultSessionV1';
const GITHUB_API_ORIGIN = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const EXTENSION_ORIGIN = chrome.runtime.getURL('').replace(/\/$/, '');
const pendingCodeByTab = {};
const syncCapturesByRequestId = new Map();
const latestSuccessfulSyncByTab = new Map();
let captureSequence = 0;
const navigationByTab = new Map();
const pendingCeremonies = new Map();
const uploadTickets = new Map();
const activeRequests = new Set();
let settingsRevision = 0;
let operationQueue = Promise.resolve();
let storageBlocked = false;
let lastActionNotice = '';
const storageReady = Promise.all([
    chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }),
    chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }),
]).then(
    () => true,
    () => false,
);

const ERROR_MESSAGES = {
    UNAUTHORIZED: 'This action is not allowed from this page.',
    INVALID_SETTINGS: 'Check the repository owner, name, token and committer fields.',
    EDITOR_UNAVAILABLE: 'Could not read the complete editor code. No files were saved.',
    EDITOR_API_UNAVAILABLE: 'The editor API is unavailable on this page. No files were saved.',
    EDITOR_DISCOVERY_FAILED:
        'The page editor integration could not be identified safely. No files were saved.',
    EDITOR_NOT_FOUND: 'No readable editor was found. No files were saved.',
    EDITOR_AMBIGUOUS: 'More than one editor could be selected. No files were saved.',
    EDITOR_MODEL_UNAVAILABLE: 'The selected editor model is unavailable. No files were saved.',
    EDITOR_SNAPSHOT_INVALID:
        'The editor returned invalid code or language data. No files were saved.',
    EDITOR_TOO_LARGE: 'The editor code exceeds the supported size. No files were saved.',
    EDITOR_READ_FAILED: 'The editor API could not read the model. No files were saved.',
    EDITOR_INJECTION_FAILED: 'Chrome could not run the editor reader. No files were saved.',
    EDITOR_READ_TIMEOUT: 'The editor reader did not respond in time. No files were saved.',
    INVALID_UPLOAD: 'The problem data or file size is not supported.',
    NOT_CONFIGURED: 'Open extension settings to configure GitHub.',
    VAULT_LOCKED: 'Open settings and unlock with your passkey PIN, then save again.',
    INVALID_UNLOCK_PROOF: 'The unlock request expired or changed. Try unlocking again.',
    VAULT_DECRYPT_FAILED:
        'Could not unlock this vault. Use its original passkey or clear settings to start again.',
    STORAGE_UNAVAILABLE: 'Settings storage is unavailable. Reload the extension and try again.',
    AUTH_FAILED: 'GitHub rejected the token. Check whether it expired or was revoked.',
    ACCESS_DENIED: 'GitHub denied access. Check repository permissions.',
    REPO_EMPTY:
        'Initialize the GitHub repository with a README or another commit, then save again.',
    REPO_NOT_FOUND: 'The repository is missing or inaccessible to this token.',
    CONFLICT: 'The repository changed during this save. Try saving again.',
    BRANCH_REJECTED:
        'GitHub rejected the branch update. Try saving again; if this repeats, check the branch protection rules or rulesets.',
    GITHUB_VALIDATION: 'GitHub could not accept this file or committer information.',
    RATE_LIMITED: 'GitHub rate limit reached. Wait before trying again.',
    NETWORK_ERROR: 'Could not connect to GitHub. Check your connection.',
    TIMEOUT: 'GitHub did not respond in time. Try again.',
    SETTINGS_CHANGED: 'Settings or lock state changed. Try the action again.',
    SAVE_SUPERSEDED: 'A newer automatic save replaced this one. This save was cancelled.',
    PAGE_UNAVAILABLE:
        'Could not connect to the NeetCode page. Check that the extension has access to neetcode.io, then try again. Your code has not been changed.',
    PAGE_CHANGED:
        'The NeetCode page changed before saving. Click the extension again on the problem you want to save.',
    GITHUB_ERROR: 'GitHub could not complete this operation.',
};

function fail(code) {
    throw Object.assign(new Error(ERROR_MESSAGES[code]), { publicCode: code });
}

function publicError(error) {
    const code = Object.hasOwn(ERROR_MESSAGES, error?.publicCode)
        ? error.publicCode
        : 'GITHUB_ERROR';
    return {
        ok: false,
        error: { code, message: ERROR_MESSAGES[code] },
    };
}

function exactKeys(value, allowed) {
    return (
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.keys(value).every(key => allowed.includes(key))
    );
}

function isOptionsSender(sender) {
    return (
        sender?.id === chrome.runtime.id &&
        sender.url === chrome.runtime.getURL('options.html') &&
        typeof sender.documentId === 'string' &&
        sender.documentId.length > 0
    );
}

function isProblemSender(sender) {
    try {
        // A content-script context may retain its initial document URL across SPA navigation.
        // Chrome's tab URL identifies the current route; origin still authenticates the sender.
        const sourceOrigin = sender.origin ?? new URL(sender.url).origin;
        const url = new URL(sender.tab?.url || sender.url);
        return (
            sender.id === chrome.runtime.id &&
            sender.frameId === 0 &&
            Number.isInteger(sender.tab?.id) &&
            sender.tab.id >= 0 &&
            sourceOrigin === 'https://neetcode.io' &&
            url.origin === 'https://neetcode.io' &&
            url.pathname.startsWith('/problems/')
        );
    } catch {
        return false;
    }
}

async function ensureStorage() {
    if (!(await storageReady) || storageBlocked) fail('STORAGE_UNAVAILABLE');
}

async function storageAction(action) {
    try {
        return await action();
    } catch {
        fail('STORAGE_UNAVAILABLE');
    }
}

function serialize(operation) {
    const result = operationQueue.then(operation, operation);
    operationQueue = result.catch(() => {});
    return result;
}

function invalidatePendingWork() {
    settingsRevision++;
    pendingCeremonies.clear();
    uploadTickets.clear();
    syncCapturesByRequestId.clear();
    latestSuccessfulSyncByTab.clear();
    for (const tabId of Object.keys(pendingCodeByTab)) delete pendingCodeByTab[tabId];
    for (const controller of activeRequests) controller.abort();
}

function validateSettings(input) {
    if (!exactKeys(input, ['username', 'repoName', 'token', 'committerName', 'committerEmail'])) {
        fail('INVALID_SETTINGS');
    }
    const result = {};
    for (const key of ['username', 'repoName', 'committerName', 'committerEmail']) {
        if (typeof input[key] !== 'string') fail('INVALID_SETTINGS');
        result[key] = input[key].trim();
    }
    if (
        !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(result.username) ||
        !/^[A-Za-z0-9._-]{1,100}$/.test(result.repoName) ||
        ['.', '..'].includes(result.repoName) ||
        result.repoName.endsWith('.git') ||
        !/^[^\x00-\x1f\x7f]{1,200}$/.test(result.committerName) ||
        result.committerEmail.length > 254 ||
        !/^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+$/.test(result.committerEmail)
    ) {
        fail('INVALID_SETTINGS');
    }
    if (
        input.token !== undefined &&
        (typeof input.token !== 'string' ||
            (input.token !== '' && !/^[\x21-\x7e]{1,1024}$/.test(input.token)))
    ) {
        fail('INVALID_SETTINGS');
    }
    return { ...result, token: input.token || '' };
}

async function readRecord() {
    const record = (await storageAction(() => chrome.storage.local.get(SETTINGS_KEY)))[
        SETTINGS_KEY
    ];
    if (!record) return null;
    try {
        if (record.schemaVersion !== 2) throw new Error();
        validateSettings({
            username: record.username,
            repoName: record.repoName,
            committerName: record.committerName,
            committerEmail: record.committerEmail,
        });
        VaultCrypto.validateVault(record.vault);
        VaultCrypto.unpack(record.sessionGeneration, 16, 16);
        VaultCrypto.unpack(record.recordGeneration || record.sessionGeneration, 16, 16);
        if (record.vault.rpId !== EXTENSION_ORIGIN) throw new Error();
    } catch {
        fail('STORAGE_UNAVAILABLE');
    }
    // Preserve already-saved v2 vaults when adding optimistic form concurrency.
    return { ...record, recordGeneration: record.recordGeneration || record.sessionGeneration };
}

async function sessionFor(record) {
    const session = (await storageAction(() => chrome.storage.session.get(SESSION_KEY)))[
        SESSION_KEY
    ];
    return session &&
        record &&
        session.vaultId === record.vault.vaultId &&
        session.sessionGeneration === record.sessionGeneration &&
        typeof session.token === 'string' &&
        /^[\x21-\x7e]{1,1024}$/.test(session.token)
        ? session
        : null;
}

async function getSettingsSummary() {
    const record = await readRecord();
    if (!record) return null;
    return {
        username: record.username,
        repoName: record.repoName,
        committerName: record.committerName,
        committerEmail: record.committerEmail,
        hasToken: true,
        isUnlocked: Boolean(await sessionFor(record)),
        recordGeneration: record.recordGeneration,
    };
}

async function getUnlockedSettings() {
    await ensureStorage();
    const record = await readRecord();
    if (!record) fail('NOT_CONFIGURED');
    const session = await sessionFor(record);
    if (!session) fail('VAULT_LOCKED');
    return {
        username: record.username,
        repoName: record.repoName,
        committerName: record.committerName,
        committerEmail: record.committerEmail,
        token: session.token,
        vaultId: record.vault.vaultId,
        sessionGeneration: record.sessionGeneration,
    };
}

function checkAutomaticSave(tabId, sequence) {
    if (sequence !== null && latestSuccessfulSyncByTab.get(tabId) !== sequence) {
        fail('SAVE_SUPERSEDED');
    }
}

async function issueUploadTicket(
    tabId,
    pageUrl = null,
    documentId = null,
    automaticSequence = null,
) {
    const revision = settingsRevision;
    const navigation = navigationByTab.get(tabId) || 0;
    const settings = await getUnlockedSettings();
    checkRevision(revision);
    if (navigation !== (navigationByTab.get(tabId) || 0)) fail('PAGE_CHANGED');
    checkAutomaticSave(tabId, automaticSequence);
    for (const [key, entry] of uploadTickets) {
        if (entry.expires < Date.now()) uploadTickets.delete(key);
    }
    if (uploadTickets.size >= 128) uploadTickets.delete(uploadTickets.keys().next().value);
    const ticket = VaultCrypto.pack(VaultCrypto.random(16));
    uploadTickets.set(ticket, {
        tabId,
        pageUrl,
        documentId,
        automaticSequence,
        revision,
        vaultId: settings.vaultId,
        sessionGeneration: settings.sessionGeneration,
        expires: Date.now() + 120000,
    });
    return ticket;
}

function consumeUploadTicket(ticket, sender, settings) {
    const entry = uploadTickets.get(ticket);
    if (!entry || entry.tabId !== sender.tab.id) fail('SETTINGS_CHANGED');
    uploadTickets.delete(ticket);
    if (
        entry.revision !== settingsRevision ||
        entry.expires < Date.now() ||
        entry.vaultId !== settings.vaultId ||
        entry.sessionGeneration !== settings.sessionGeneration
    ) {
        fail('SETTINGS_CHANGED');
    }
    if (entry.pageUrl && entry.pageUrl !== (sender.tab.url || sender.url)) fail('PAGE_CHANGED');
    if (entry.documentId && entry.documentId !== sender.documentId) fail('PAGE_CHANGED');
    checkAutomaticSave(entry.tabId, entry.automaticSequence);
    return entry;
}

async function beginVaultCeremony(mode, sender, revision) {
    const record = await readRecord();
    checkRevision(revision);
    if (mode === 'setup' && record) fail('INVALID_UNLOCK_PROOF');
    if (mode === 'unlock' && !record) fail('NOT_CONFIGURED');
    const now = Date.now();
    for (const [key, entry] of pendingCeremonies) {
        if (entry.expires < now || entry.documentId === sender.documentId) {
            pendingCeremonies.delete(key);
        }
    }
    if (pendingCeremonies.size >= 16) fail('INVALID_UNLOCK_PROOF');
    const ceremony = {
        ceremonyId: VaultCrypto.pack(VaultCrypto.random(16)),
        challenge: VaultCrypto.pack(VaultCrypto.random(32)),
        rpId: EXTENSION_ORIGIN,
        prfSalt: record?.vault.prfSalt || VaultCrypto.pack(VaultCrypto.random(32)),
        ...(record
            ? { credentialId: record.vault.credentialId }
            : { userId: VaultCrypto.pack(VaultCrypto.random(32)) }),
    };
    pendingCeremonies.set(ceremony.ceremonyId, {
        ...ceremony,
        mode,
        documentId: sender.documentId,
        revision: settingsRevision,
        expires: now + 120000,
    });
    return { ok: true, ceremony };
}

async function consumeProof(proof, sender, mode) {
    const entry = pendingCeremonies.get(proof?.ceremonyId);
    if (!entry || entry.documentId !== sender.documentId) fail('INVALID_UNLOCK_PROOF');
    pendingCeremonies.delete(proof.ceremonyId);
    try {
        if (
            entry.mode !== mode ||
            entry.revision !== settingsRevision ||
            entry.expires < Date.now()
        ) {
            throw new Error();
        }
        VaultCrypto.unpack(proof.credentialId, 1, 1024);
        if (entry.credentialId && entry.credentialId !== proof.credentialId) throw new Error();
        const client = JSON.parse(
            new TextDecoder('utf-8', { fatal: true }).decode(
                VaultCrypto.unpack(proof.clientDataJSON, 1, 4096),
            ),
        );
        if (
            client.type !== 'webauthn.get' ||
            client.origin !== EXTENSION_ORIGIN ||
            client.challenge !== entry.challenge ||
            client.crossOrigin === true
        ) {
            throw new Error();
        }
        const auth = VaultCrypto.unpack(proof.authenticatorData, 37, 4096);
        const hash = new Uint8Array(
            await crypto.subtle.digest('SHA-256', new TextEncoder().encode(EXTENSION_ORIGIN)),
        );
        if ((auth[32] & 5) !== 5 || !hash.every((byte, index) => auth[index] === byte)) {
            throw new Error();
        }
        const output = VaultCrypto.unpack(proof.prfOutput, 32, 32);
        if (mode === 'setup' && proof.enrollmentPrfOutput !== proof.prfOutput) throw new Error();
        if (entry.revision !== settingsRevision) throw new Error();
        return { entry, output, credentialId: proof.credentialId };
    } catch {
        fail('INVALID_UNLOCK_PROOF');
    }
}

async function removeSession() {
    try {
        await chrome.storage.session.remove(SESSION_KEY);
    } catch {
        storageBlocked = true;
        fail('STORAGE_UNAVAILABLE');
    }
}

async function saveSettings(input, proof, sender, revision, expectedVersion) {
    const fields = validateSettings(input);
    const record = await readRecord();
    checkRevision(revision);
    if ((record?.recordGeneration || null) !== expectedVersion) fail('SETTINGS_CHANGED');
    let vault = record?.vault;
    const token = fields.token;
    if (token) {
        const verified = await consumeProof(proof, sender, record ? 'unlock' : 'setup');
        if (record) {
            try {
                await VaultCrypto.decryptToken(vault, verified.output);
            } catch {
                fail('VAULT_DECRYPT_FAILED');
            }
        }
        vault = await VaultCrypto.encryptToken(token, verified.output, {
            vaultId: VaultCrypto.pack(VaultCrypto.random(16)),
            rpId: EXTENSION_ORIGIN,
            credentialId: verified.credentialId,
            prfSalt: verified.entry.prfSalt,
        });
        if (verified.entry.revision !== settingsRevision) fail('SETTINGS_CHANGED');
    } else if (!record) fail('INVALID_SETTINGS');
    checkRevision(revision);
    await removeSession();
    checkRevision(revision);
    const { token: _unused, ...publicFields } = fields;
    const sessionGeneration = VaultCrypto.pack(VaultCrypto.random(16));
    await storageAction(() =>
        chrome.storage.local.set({
            [SETTINGS_KEY]: {
                schemaVersion: 2,
                ...publicFields,
                vault,
                sessionGeneration,
                recordGeneration: VaultCrypto.pack(VaultCrypto.random(16)),
            },
        }),
    );
    checkRevision(revision);
    return {
        ok: true,
        settings: await getSettingsSummary(),
        message: 'Settings saved and locked. Choose Unlock with PIN to continue.',
    };
}

async function completeVaultUnlock(proof, sender) {
    const verified = await consumeProof(proof, sender, 'unlock');
    const record = await readRecord();
    if (!record) fail('NOT_CONFIGURED');
    let token;
    try {
        token = await VaultCrypto.decryptToken(record.vault, verified.output);
    } catch {
        fail('VAULT_DECRYPT_FAILED');
    }
    if (verified.entry.revision !== settingsRevision) fail('SETTINGS_CHANGED');
    await storageAction(() =>
        chrome.storage.session.set({
            [SESSION_KEY]: {
                vaultId: record.vault.vaultId,
                sessionGeneration: record.sessionGeneration,
                token,
            },
        }),
    );
    return { ok: true, settings: await getSettingsSummary() };
}

async function lockVault() {
    let failed = false;
    try {
        const record = await readRecord();
        // Independently attempt both stores: either success invalidates old sessions.
        if (record) {
            await storageAction(() =>
                chrome.storage.local.set({
                    [SETTINGS_KEY]: {
                        ...record,
                        sessionGeneration: VaultCrypto.pack(VaultCrypto.random(16)),
                    },
                }),
            );
        }
    } catch {
        failed = true;
    }
    try {
        await removeSession();
    } catch {
        failed = true;
    }
    if (failed) {
        storageBlocked = true;
        fail('STORAGE_UNAVAILABLE');
    }
    return { ok: true, settings: await getSettingsSummary() };
}

async function clearSettings() {
    let failed = false;
    try {
        await chrome.storage.local.remove(SETTINGS_KEY);
    } catch {
        failed = true;
    }
    try {
        await removeSession();
    } catch {
        failed = true;
    }
    if (failed) {
        storageBlocked = true;
        fail('STORAGE_UNAVAILABLE');
    }
    return { ok: true };
}

function validateUploadPayload(payload) {
    if (
        !exactKeys(payload, ['category', 'title', 'legacyTitle', 'date', 'files']) ||
        !['System Design', 'Data Structures & Algorithms'].includes(payload.category) ||
        typeof payload.title !== 'string' ||
        !/^[^<>:"/\\|?*\x00-\x1f\x7f]{1,200}$/.test(payload.title) ||
        ['.', '..'].includes(payload.title) ||
        /[. ]$/.test(payload.title) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(payload.title) ||
        // Folder name produced by versions before Windows-safe slugs; only reused, never created.
        (payload.legacyTitle !== undefined &&
            (typeof payload.legacyTitle !== 'string' ||
                !/^[^/\\\x00-\x1f\x7f]{1,200}$/.test(payload.legacyTitle) ||
                ['.', '..'].includes(payload.legacyTitle))) ||
        typeof payload.date !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(payload.date) ||
        Number.isNaN(Date.parse(payload.date)) ||
        new Date(payload.date).toISOString().slice(0, 10) !== payload.date ||
        !Array.isArray(payload.files) ||
        payload.files.length < 1 ||
        payload.files.length > 2
    ) {
        fail('INVALID_UPLOAD');
    }
    const kinds = new Set();
    let bytes = 0;
    for (const file of payload.files) {
        if (
            !exactKeys(file, ['kind', 'extension', 'content']) ||
            kinds.has(file.kind) ||
            typeof file.content !== 'string' ||
            (file.kind === 'problem'
                ? file.extension !== 'md'
                : file.kind !== 'solution' ||
                  ![
                      'py',
                      'java',
                      'cpp',
                      'c',
                      'cs',
                      'js',
                      'ts',
                      'go',
                      'rs',
                      'kt',
                      'swift',
                      'rb',
                      'php',
                      'scala',
                      'dart',
                      'rkt',
                      'ex',
                      'erl',
                      'fs',
                      'r',
                      'pl',
                      'hs',
                      'lua',
                      'sh',
                      'sql',
                  ].includes(file.extension))
        ) {
            fail('INVALID_UPLOAD');
        }
        kinds.add(file.kind);
        bytes += new TextEncoder().encode(file.content).byteLength;
    }
    if (!kinds.has('problem') || bytes > 1048576) fail('INVALID_UPLOAD');
    return payload;
}

function checkRevision(revision) {
    if (revision !== settingsRevision) fail('SETTINGS_CHANGED');
}

async function githubRequest(settings, endpointPath, init, revision, refUpdate = false) {
    checkRevision(revision);
    const controller = new AbortController();
    activeRequests.add(controller);
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, 15000);
    let onAbort;
    const aborted = new Promise((_resolve, reject) => {
        onAbort = () => reject(new Error('Request cancelled'));
        controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
        const response = await Promise.race([
            fetch(`${GITHUB_API_ORIGIN}${endpointPath}`, {
                ...init,
                signal: controller.signal,
                redirect: 'error',
                credentials: 'omit',
                headers: {
                    Accept: 'application/vnd.github+json',
                    'X-GitHub-Api-Version': GITHUB_API_VERSION,
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${settings.token}`,
                },
            }),
            aborted,
        ]);
        checkRevision(revision);
        if (response.ok || response.status === 404) {
            const data =
                response.ok && init.method !== 'PATCH'
                    ? await Promise.race([response.json(), aborted])
                    : undefined;
            checkRevision(revision);
            return { status: response.status, data };
        }
        if (
            response.status === 429 ||
            (response.status === 403 &&
                (response.headers.get('x-ratelimit-remaining') === '0' ||
                    response.headers.get('retry-after')))
        ) {
            fail('RATE_LIMITED');
        }
        fail(
            {
                401: 'AUTH_FAILED',
                403: 'ACCESS_DENIED',
                409: 'CONFLICT',
                422: refUpdate ? 'BRANCH_REJECTED' : 'GITHUB_VALIDATION',
            }[response.status] || 'GITHUB_ERROR',
        );
    } catch (error) {
        checkRevision(revision);
        if (error.publicCode) throw error;
        fail(timedOut ? 'TIMEOUT' : 'NETWORK_ERROR');
    } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener('abort', onAbort);
        activeRequests.delete(controller);
    }
}

function repositoryPath(settings) {
    return `/repos/${encodeURIComponent(settings.username)}/${encodeURIComponent(settings.repoName)}`;
}

async function testGitHubConnection(input, revision) {
    const fields = validateSettings(input);
    if (!fields.token) fields.token = (await getUnlockedSettings()).token;
    const user = await githubRequest(fields, '/user', { method: 'GET' }, revision);
    if (user.status !== 200) fail('AUTH_FAILED');
    const repo = await githubRequest(fields, repositoryPath(fields), { method: 'GET' }, revision);
    if (repo.status === 404) fail('REPO_NOT_FOUND');
    return {
        ok: true,
        message: 'Authentication and repository access verified. Write permission is not verified.',
    };
}

function encodeUtf8Base64(content) {
    const bytes = new TextEncoder().encode(content);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    return btoa(binary);
}

function githubSha(response, expectedStatus = 201) {
    if (
        response.status !== expectedStatus ||
        typeof response.data?.sha !== 'string' ||
        !response.data.sha
    ) {
        fail(response.status === 404 ? 'REPO_NOT_FOUND' : 'GITHUB_ERROR');
    }
    return response.data.sha;
}

async function uploadProblem(payload, revision, uploadTicket, sender) {
    validateUploadPayload(payload);
    const settings = await getUnlockedSettings();
    checkRevision(revision);
    const ticket = consumeUploadTicket(uploadTicket, sender, settings);
    const repo = repositoryPath(settings);
    const request = async (path, method = 'GET', body, refUpdate = false) => {
        checkRevision(revision);
        checkAutomaticSave(ticket.tabId, ticket.automaticSequence);
        const response = await githubRequest(
            settings,
            `${repo}${path}`,
            { method, ...(body ? { body: JSON.stringify(body) } : {}) },
            revision,
            refUpdate,
        );
        // Recheck across network waits, but do not label an already-published PATCH cancelled.
        if (method !== 'PATCH') checkAutomaticSave(ticket.tabId, ticket.automaticSequence);
        return response;
    };
    const repository = await request('');
    if (repository.status === 404) fail('REPO_NOT_FOUND');
    const branch = repository.data?.default_branch;
    if (typeof branch !== 'string' || !branch) fail('GITHUB_ERROR');
    // Documented form heads/<branch>: keep slashes, encode each segment.
    const refPath = `heads/${branch.split('/').map(encodeURIComponent).join('/')}`;
    let reference;
    try {
        reference = await request(`/git/ref/${refPath}`);
    } catch (error) {
        // GitHub may report an empty Git database as 409 instead of a missing ref.
        if (error.publicCode === 'CONFLICT' && repository.data.size === 0) fail('REPO_EMPTY');
        throw error;
    }
    if (reference.status === 404) fail(repository.data.size === 0 ? 'REPO_EMPTY' : 'CONFLICT');
    const head = reference.data?.object?.sha;
    if (typeof head !== 'string' || !head) fail('GITHUB_ERROR');
    const parent = await request(`/git/commits/${encodeURIComponent(head)}`);
    const baseTree = parent.data?.tree?.sha;
    if (parent.status !== 200 || typeof baseTree !== 'string' || !baseTree) fail('GITHUB_ERROR');
    // All existence checks use the same immutable commit as the new commit's parent.
    const pathExists = async (path, kind = 'file') => {
        const encodedPath = path.split('/').map(encodeURIComponent).join('/');
        const existing = await request(`/contents/${encodedPath}?ref=${encodeURIComponent(head)}`);
        const present = existing.status === 200;
        if (
            present &&
            (kind === 'directory' ? !Array.isArray(existing.data) : existing.data?.type !== 'file')
        ) {
            fail('CONFLICT');
        }
        if (existing.status !== 404 && !present) fail('GITHUB_ERROR');
        return present;
    };
    const fileExists = path => pathExists(path);
    // Keep saving into a folder created under the old naming rules, so its notes stay together.
    let folder = payload.title;
    const legacy = payload.legacyTitle;
    if (
        legacy &&
        legacy !== payload.title &&
        !(await pathExists(`${payload.category}/${payload.title}`, 'directory')) &&
        (await fileExists(`${payload.category}/${legacy}/problem.md`))
    ) {
        folder = legacy;
    }
    const files = [];
    const changes = [];
    for (const file of payload.files) {
        const path = `${payload.category}/${folder}/${file.kind}.${file.extension}`;
        const present = await fileExists(path);
        const skipped = present && file.kind === 'problem';
        files.push({ kind: file.kind, updated: present && !skipped, skipped });
        if (!skipped) changes.push({ file, path });
    }
    const updated = files.some(file => file.updated);
    const unchanged = {
        ok: true,
        updated: false,
        unchanged: true,
        files: files.map(file => ({ ...file, updated: false, skipped: true })),
    };
    if (!changes.length) return unchanged;
    const tree = [];
    for (const { file, path } of changes) {
        const blob = await request('/git/blobs', 'POST', {
            encoding: 'base64',
            content: encodeUtf8Base64(file.content),
        });
        tree.push({ path, mode: '100644', type: 'blob', sha: githubSha(blob) });
    }
    const newTree = githubSha(await request('/git/trees', 'POST', { base_tree: baseTree, tree }));
    if (newTree === baseTree) return unchanged;
    const identity = { name: settings.committerName, email: settings.committerEmail };
    const commit = githubSha(
        await request('/git/commits', 'POST', {
            message: `${updated ? 'Updated' : 'Added'} ${folder} on ${payload.date}`,
            tree: newTree,
            parents: [head],
            author: identity,
            committer: identity,
        }),
    );
    // Git objects are unreachable until this single non-forced branch update succeeds.
    const published = await request(
        `/git/refs/${refPath}`,
        'PATCH',
        { sha: commit, force: false },
        true,
    );
    if (published.status !== 200) fail(published.status === 404 ? 'CONFLICT' : 'GITHUB_ERROR');
    return { ok: true, updated, unchanged: false, files };
}

// Runs in the page world without credentials or extension state. Never scrape rendered lines.
function readEditorModel(pageUrl) {
    const unavailable = errorCode => ({ errorCode });
    if (globalThis.location.href !== pageUrl) return unavailable('PAGE_CHANGED');
    try {
        const isApi = api =>
            typeof api?.getEditors === 'function' &&
            typeof api.getModels === 'function' &&
            typeof api.EditorOption?.readOnly === 'number';
        let api = globalThis.monaco?.editor;
        if (!isApi(api)) {
            // Read registered factory descriptions as data. Never fetch/evaluate source or
            // require every module: only bounded candidates advertising Monaco's exports.
            const candidates = [];
            const seenRuntimes = new Set();
            let inspected = 0;
            let unsafe = false;
            const queues = Object.getOwnPropertyNames(globalThis).filter(name =>
                name.startsWith('webpackChunk'),
            );
            if (queues.length > 32) return unavailable('EDITOR_DISCOVERY_FAILED');
            for (const name of queues) {
                const queue = Object.getOwnPropertyDescriptor(globalThis, name)?.value;
                if (
                    !Array.isArray(queue) ||
                    typeof queue.push !== 'function' ||
                    queue.push === Array.prototype.push
                ) {
                    continue;
                }
                let active = true;
                const entry = [
                    [`neetcodeTrackingEditor_${Date.now()}_${Math.random().toString(36).slice(2)}`],
                    {},
                    runtime => {
                        if (
                            !active ||
                            typeof runtime !== 'function' ||
                            !runtime.m ||
                            seenRuntimes.has(runtime)
                        ) {
                            return;
                        }
                        seenRuntimes.add(runtime);
                        const ids = Object.keys(runtime.m);
                        inspected += ids.length;
                        if (inspected > 10000) {
                            unsafe = true;
                            return;
                        }
                        for (const id of ids) {
                            const factory = runtime.m[id];
                            if (typeof factory !== 'function') continue;
                            const source = Function.prototype.toString.call(factory).slice(0, 4096);
                            if (
                                ['editor', 'languages', 'Uri', 'Range', 'KeyCode'].every(key =>
                                    new RegExp(`(?:[,{])\\s*${key}\\s*:`).test(source),
                                )
                            ) {
                                candidates.push({ runtime, id });
                                if (candidates.length > 8) {
                                    unsafe = true;
                                    return;
                                }
                            }
                        }
                    },
                ];
                try {
                    queue.push(entry);
                } catch {
                    unsafe = true;
                } finally {
                    active = false;
                    // Preserve the page's loader and all pre-existing chunk entries.
                    const index = Array.prototype.indexOf.call(queue, entry);
                    if (index >= 0) Array.prototype.splice.call(queue, index, 1);
                }
                if (unsafe) return unavailable('EDITOR_DISCOVERY_FAILED');
            }
            const apis = [];
            for (const candidate of candidates) {
                let found;
                try {
                    found = candidate.runtime(candidate.id)?.editor;
                } catch {
                    return unavailable('EDITOR_DISCOVERY_FAILED');
                }
                if (!isApi(found)) continue;
                if (
                    !apis.some(
                        known =>
                            known.getEditors === found.getEditors &&
                            known.getModels === found.getModels &&
                            known.EditorOption.readOnly === found.EditorOption.readOnly,
                    )
                ) {
                    apis.push(found);
                }
            }
            if (apis.length > 1) return unavailable('EDITOR_AMBIGUOUS');
            api = apis[0];
        }
        if (!api) return unavailable('EDITOR_API_UNAVAILABLE');
        const candidates = [];
        for (const editor of api.getEditors()) {
            const node = editor.getDomNode();
            if (!node?.isConnected || !node.getClientRects().length) continue;
            if (typeof editor.getOption !== 'function') {
                return unavailable('EDITOR_API_UNAVAILABLE');
            }
            const readOnly = editor.getOption(api.EditorOption.readOnly);
            if (typeof readOnly !== 'boolean') return unavailable('EDITOR_API_UNAVAILABLE');
            if (!readOnly) candidates.push(editor);
        }
        if (!candidates.length) return unavailable('EDITOR_NOT_FOUND');
        if (candidates.length !== 1) return unavailable('EDITOR_AMBIGUOUS');
        const model = candidates[0].getModel();
        if (!model || model.isDisposed()) return unavailable('EDITOR_MODEL_UNAVAILABLE');
        const code = model.getValue();
        const language = model.getLanguageId();
        if (globalThis.location.href !== pageUrl) return unavailable('PAGE_CHANGED');
        if (
            typeof code !== 'string' ||
            typeof language !== 'string' ||
            !language ||
            language.length > 100
        ) {
            return unavailable('EDITOR_SNAPSHOT_INVALID');
        }
        if (code.length > 1048576) return unavailable('EDITOR_TOO_LARGE');
        return { code, language };
    } catch {
        return unavailable('EDITOR_READ_FAILED');
    }
}

async function getEditorCode(sender, pageUrl, revision) {
    if (typeof pageUrl !== 'string' || pageUrl !== (sender.tab.url || sender.url)) {
        fail('PAGE_CHANGED');
    }
    let timer;
    try {
        const results = await Promise.race([
            chrome.scripting.executeScript({
                target: { tabId: sender.tab.id, frameIds: [0] },
                world: 'MAIN',
                func: readEditorModel,
                args: [pageUrl],
            }),
            new Promise((_resolve, reject) => {
                timer = setTimeout(() => reject({ publicCode: 'EDITOR_READ_TIMEOUT' }), 5000);
            }),
        ]);
        checkRevision(revision);
        const snapshot = results?.[0]?.result;
        const pageErrors = [
            'EDITOR_API_UNAVAILABLE',
            'EDITOR_DISCOVERY_FAILED',
            'EDITOR_NOT_FOUND',
            'EDITOR_AMBIGUOUS',
            'EDITOR_MODEL_UNAVAILABLE',
            'EDITOR_SNAPSHOT_INVALID',
            'EDITOR_TOO_LARGE',
            'EDITOR_READ_FAILED',
            'PAGE_CHANGED',
        ];
        if (pageErrors.includes(snapshot?.errorCode)) fail(snapshot.errorCode);
        if (
            typeof snapshot?.code !== 'string' ||
            typeof snapshot.language !== 'string' ||
            !snapshot.language ||
            snapshot.language.length > 100
        ) {
            fail('EDITOR_SNAPSHOT_INVALID');
        }
        if (new TextEncoder().encode(snapshot.code).byteLength > 1048576) fail('EDITOR_TOO_LARGE');
        return { ok: true, code: snapshot.code, language: snapshot.language };
    } catch (error) {
        if (error.publicCode) throw error;
        fail('EDITOR_INJECTION_FAILED');
    } finally {
        clearTimeout(timer);
    }
}

const OPTIONS_OPERATIONS = new Set([
    'GET_SETTINGS',
    'BEGIN_VAULT_SETUP',
    'BEGIN_VAULT_UNLOCK',
    'COMPLETE_VAULT_UNLOCK',
    'LOCK_VAULT',
    'SAVE_SETTINGS',
    'TEST_CONNECTION',
    'CLEAR_SETTINGS',
]);

async function handleMessage(message, sender, revision) {
    await ensureStorage();
    if (!['LOCK_VAULT', 'CLEAR_SETTINGS'].includes(message.type)) checkRevision(revision);
    switch (message.type) {
        case 'GET_SETTINGS': {
            const notice = lastActionNotice;
            lastActionNotice = '';
            return {
                ok: true,
                settings: await getSettingsSummary(),
                ...(notice ? { notice } : {}),
            };
        }
        case 'BEGIN_VAULT_SETUP':
            return beginVaultCeremony('setup', sender, revision);
        case 'BEGIN_VAULT_UNLOCK':
            return beginVaultCeremony('unlock', sender, revision);
        case 'COMPLETE_VAULT_UNLOCK':
            return completeVaultUnlock(message.unlockProof, sender);
        case 'SAVE_SETTINGS':
            return saveSettings(
                message.settings,
                message.unlockProof,
                sender,
                revision,
                message.expectedVersion ?? null,
            );
        case 'LOCK_VAULT':
            return lockVault();
        case 'CLEAR_SETTINGS':
            return clearSettings();
        case 'TEST_CONNECTION':
            return testGitHubConnection(message.settings, revision);
        case 'GET_EDITOR_CODE':
            return getEditorCode(sender, message.pageUrl, revision);
        case 'UPLOAD_PROBLEM':
            return uploadProblem(message.payload, revision, message.uploadTicket, sender);
        case 'OPEN_SETTINGS':
            await chrome.runtime.openOptionsPage();
            return { ok: true };
    }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const type = message?.type;
    if (
        !OPTIONS_OPERATIONS.has(type) &&
        !['UPLOAD_PROBLEM', 'OPEN_SETTINGS', 'GET_EDITOR_CODE'].includes(type)
    ) {
        return false;
    }
    if (!(OPTIONS_OPERATIONS.has(type) ? isOptionsSender(sender) : isProblemSender(sender))) {
        sendResponse(publicError({ publicCode: 'UNAUTHORIZED' }));
        return false;
    }
    if (type === 'SAVE_SETTINGS') {
        try {
            validateSettings(message.settings);
        } catch (error) {
            sendResponse(publicError(error));
            return false;
        }
        const entry = pendingCeremonies.get(message.unlockProof?.ceremonyId);
        const ownProof =
            entry?.documentId === sender.documentId && entry.revision === settingsRevision
                ? entry
                : null;
        invalidatePendingWork();
        if (ownProof) {
            pendingCeremonies.set(ownProof.ceremonyId, { ...ownProof, revision: settingsRevision });
        }
    }
    // Lock/clear invalidate active and queued operations immediately, before waiting.
    if (type === 'LOCK_VAULT' || type === 'CLEAR_SETTINGS') invalidatePendingWork();
    const revision = settingsRevision;
    serialize(() => handleMessage(message, sender, revision)).then(sendResponse, error =>
        sendResponse(publicError(error)),
    );
    return true;
});

chrome.runtime.onInstalled.addListener(details => {
    if (details.reason === 'install') chrome.runtime.openOptionsPage().catch(() => {});
});

function readRequestData(details) {
    const chunks = details.requestBody?.raw;
    if (
        !Array.isArray(chunks) ||
        !chunks.length ||
        chunks.some(chunk => !(chunk.bytes instanceof ArrayBuffer))
    ) {
        return null;
    }
    const size = chunks.reduce((total, chunk) => total + chunk.bytes.byteLength, 0);
    if (size > 2097152) return null;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const text =
        chunks.map(chunk => decoder.decode(chunk.bytes, { stream: true })).join('') +
        decoder.decode();
    const parsed = JSON.parse(text);
    return parsed?.data || parsed;
}

chrome.webRequest.onBeforeRequest.addListener(
    details => {
        if (details.type === 'main_frame' && details.tabId >= 0) {
            discardTabCaptures(details.tabId);
            return;
        }
        if (details.url.includes('githubFunctionHttp')) {
            // This endpoint also serves polling, settings and historical syncs.
            // Only a submitted-code commit may consume the pending capture.
            let data;
            try {
                data = readRequestData(details);
                if (details.method !== 'POST' || data?.functionId !== 'commitToGitHub') {
                    return;
                }
            } catch {
                return;
            }
            const stored = pendingCodeByTab[details.tabId];
            if (
                !stored ||
                details.frameId !== 0 ||
                details.documentId !== stored.documentId ||
                data.problemId !== stored.title ||
                data.code !== stored.code
            ) {
                return;
            }
            delete pendingCodeByTab[details.tabId];
            if (typeof details.requestId !== 'string') return;
            for (const [id, capture] of syncCapturesByRequestId) {
                if (Date.now() - capture.started > 120000) syncCapturesByRequestId.delete(id);
            }
            if (syncCapturesByRequestId.size >= 128) {
                syncCapturesByRequestId.delete(syncCapturesByRequestId.keys().next().value);
            }
            syncCapturesByRequestId.set(details.requestId, {
                ...stored,
                tabId: details.tabId,
                started: Date.now(),
            });
            return;
        }
        if (details.url.includes('executeCodeFunctionHttp')) {
            if (
                details.frameId !== 0 ||
                typeof details.documentId !== 'string' ||
                !details.documentId
            ) {
                return;
            }
            delete pendingCodeByTab[details.tabId];
            if (details.requestBody && details.requestBody.raw) {
                try {
                    const data = readRequestData(details);

                    const title = data.problemId;
                    const code = data.rawCode;
                    const language =
                        typeof data.language === 'string'
                            ? data.language
                            : typeof data.lang === 'string'
                              ? data.lang
                              : null;
                    if (typeof title !== 'string' || !title || typeof code !== 'string') return;

                    if (details.tabId >= 0) {
                        // Store safely per tab
                        const navigation = navigationByTab.get(details.tabId) || 0;
                        const initialBinding = { pending: true, destinations: [] };
                        // Bind to Chrome's actual page URL, not NeetCode's backend problem ID.
                        const pageUrl = chrome.tabs
                            .get(details.tabId)
                            .then(tab => {
                                const currentNavigation = navigationByTab.get(details.tabId) || 0;
                                const destination = initialBinding.destinations[0];
                                const key = submissionRouteKey(tab.url);
                                // A destination-only result cannot establish the original page.
                                const provenTransition =
                                    initialBinding.destinations.length === 1 &&
                                    currentNavigation === navigation + 1 &&
                                    tab.url !== destination &&
                                    key &&
                                    key === submissionRouteKey(destination);
                                return (navigation === currentNavigation || provenTransition) &&
                                    isProblemSender({
                                        id: chrome.runtime.id,
                                        tab,
                                        url: tab.url,
                                        frameId: 0,
                                    })
                                    ? tab.url
                                    : null;
                            })
                            .catch(() => null)
                            .finally(() => {
                                initialBinding.pending = false;
                            });
                        pendingCodeByTab[details.tabId] = {
                            initialBinding,
                            documentId: details.documentId,
                            title,
                            code,
                            language,
                            navigation,
                            pageUrl,
                            sequence: ++captureSequence,
                        };
                    }
                } catch {
                    /* Ignore incomplete or malformed request bodies. */
                }
            }
        }
    },
    {
        urls: ['https://neetcode.io/*'],
    },
    ['requestBody'],
);

function sendToTab(tabId, message, documentId = null) {
    return chrome.tabs.sendMessage(tabId, message, {
        frameId: 0,
        ...(documentId ? { documentId } : {}),
    });
}

async function ensurePageReceiver(tabId, documentId = null) {
    // Probe before sending work: retrying an actual save could duplicate commits.
    const ready = async () => {
        let timer;
        try {
            const result = await Promise.race([
                sendToTab(tabId, { type: 'PAGE_READY' }, documentId),
                new Promise(resolve => {
                    timer = setTimeout(() => resolve(null), 2000);
                }),
            ]);
            return result?.ready === true;
        } finally {
            clearTimeout(timer);
        }
    };
    try {
        if (await ready()) return;
    } catch {
        /* An update can disconnect an already-open tab. */
    }
    try {
        await chrome.scripting.executeScript({
            target: documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [0] },
            world: 'ISOLATED',
            files: ['content-script.js'],
        });
        if (await ready()) return;
    } catch {
        /* Never expose raw browser errors or reload the user's editor. */
    }
    fail('PAGE_UNAVAILABLE');
}

chrome.webRequest.onCompleted.addListener(
    async details => {
        if (!details.url.includes('githubFunctionHttp')) return;

        const tabId = details.tabId;
        if (tabId < 0) return;

        const stored = syncCapturesByRequestId.get(details.requestId);
        syncCapturesByRequestId.delete(details.requestId);
        if (
            !stored ||
            stored.tabId !== tabId ||
            details.documentId !== stored.documentId ||
            !(details.statusCode >= 200 && details.statusCode < 300) ||
            Date.now() - stored.started > 120000
        ) {
            return;
        }
        if (stored.sequence <= (latestSuccessfulSyncByTab.get(tabId) || 0)) return;
        latestSuccessfulSyncByTab.set(tabId, stored.sequence);
        try {
            const pageUrl = await stored.pageUrl;
            if (!pageUrl || stored.navigation !== (navigationByTab.get(tabId) || 0)) {
                fail('PAGE_CHANGED');
            }
            const uploadTicket = await issueUploadTicket(
                tabId,
                pageUrl,
                stored.documentId,
                stored.sequence,
            );
            await ensurePageReceiver(tabId, stored.documentId);
            if (stored.navigation !== (navigationByTab.get(tabId) || 0)) fail('PAGE_CHANGED');
            if (latestSuccessfulSyncByTab.get(tabId) !== stored.sequence) return;
            const response = await sendToTab(
                tabId,
                {
                    type: 'CODE_DATA',
                    title: stored.title,
                    code: stored.code,
                    language: stored.language,
                    uploadTicket,
                    pageUrl,
                },
                stored.documentId,
            );
            // The receiver explains stale-page rejection; never retry a delivered save.
            if (response?.reason === 'PAGE_CHANGED') return;
            if (response?.accepted !== true) fail('PAGE_UNAVAILABLE');
        } catch (error) {
            if (
                ['VAULT_LOCKED', 'NOT_CONFIGURED', 'STORAGE_UNAVAILABLE'].includes(error.publicCode)
            ) {
                // An update invalidates receivers as well as the unlocked session.
                // Recover only the notification path; never extract or upload while blocked.
                await ensurePageReceiver(tabId, stored.documentId).catch(() => {});
            }
            await sendToTab(
                tabId,
                {
                    type: 'SAVE_BLOCKED',
                    error: publicError(error).error,
                },
                stored.documentId,
            ).catch(() => {});
        }
    },
    { urls: ['https://neetcode.io/api/*'] },
);

chrome.webRequest.onErrorOccurred.addListener(
    details => {
        syncCapturesByRequestId.delete(details.requestId);
    },
    { urls: ['https://neetcode.io/api/*'] },
);

chrome.action.onClicked.addListener(async tab => {
    lastActionNotice = '';
    try {
        if (!isProblemSender({ id: chrome.runtime.id, tab, url: tab.url, frameId: 0 })) {
            lastActionNotice = 'Open a NeetCode problem page, then click the extension to save it.';
            await chrome.runtime.openOptionsPage();
            return;
        }
        const uploadTicket = await issueUploadTicket(tab.id, tab.url);
        await ensurePageReceiver(tab.id);
        const response = await sendToTab(tab.id, {
            type: 'MANUAL_TRIGGER',
            uploadTicket,
            pageUrl: tab.url,
        });
        if (response?.reason === 'PAGE_CHANGED') fail('PAGE_CHANGED');
        if (response?.accepted !== true) throw new Error('Save delivery was not acknowledged');
    } catch (error) {
        lastActionNotice = error.publicCode
            ? ERROR_MESSAGES[error.publicCode]
            : 'The save could not be confirmed. Check your repository before trying again.';
        await chrome.runtime.openOptionsPage().catch(() => {});
    }
});

chrome.tabs.onRemoved.addListener(tabId => {
    delete pendingCodeByTab[tabId];
    navigationByTab.delete(tabId);
    latestSuccessfulSyncByTab.delete(tabId);
    for (const [id, capture] of syncCapturesByRequestId) {
        if (capture.tabId === tabId) syncCapturesByRequestId.delete(id);
    }
    for (const [ticket, entry] of uploadTickets) {
        if (entry.tabId === tabId) uploadTickets.delete(ticket);
    }
});

function submissionRouteKey(value) {
    try {
        const url = new URL(value);
        const match = url.pathname.match(/^(\/problems\/[^/]+)(?:\/(?:question|history))?\/?$/);
        const indices = url.searchParams.getAll('submissionIndex');
        if (
            url.origin !== 'https://neetcode.io' ||
            !match ||
            indices.length > 1 ||
            (indices.length && !/^\d+$/.test(indices[0]))
        ) {
            return null;
        }
        url.pathname = match[1];
        url.searchParams.delete('submissionIndex');
        return url.href;
    } catch {
        return null;
    }
}

function rebindSubmissionCapture(capture, pageUrl, navigation, tabId) {
    // Shared with a sync association created before the initial lookup resolves.
    if (capture.initialBinding.pending && capture.initialBinding.destinations.length < 2) {
        capture.initialBinding.destinations.push(pageUrl);
    }
    const previousUrl = capture.pageUrl;
    capture.navigation = navigation;
    // Only submission-result navigation on the same problem may rebind a capture.
    // A failed binding stays null, even if the user subsequently returns.
    capture.pageUrl = Promise.resolve(previousUrl).then(oldUrl => {
        const key = oldUrl && submissionRouteKey(oldUrl);
        const boundUrl = key && key === submissionRouteKey(pageUrl) ? pageUrl : null;
        if (!boundUrl) {
            // Release cancelled solution data without deleting a newer capture.
            if (pendingCodeByTab[tabId] === capture) delete pendingCodeByTab[tabId];
            for (const [id, stored] of syncCapturesByRequestId) {
                if (stored === capture) syncCapturesByRequestId.delete(id);
            }
        }
        return boundUrl;
    });
}

function discardTabCaptures(tabId) {
    navigationByTab.set(tabId, (navigationByTab.get(tabId) || 0) + 1);
    delete pendingCodeByTab[tabId];
    latestSuccessfulSyncByTab.delete(tabId);
    for (const [id, capture] of syncCapturesByRequestId) {
        if (capture.tabId === tabId) syncCapturesByRequestId.delete(id);
    }
    for (const [ticket, entry] of uploadTickets) {
        if (entry.tabId === tabId) uploadTickets.delete(ticket);
    }
}

chrome.tabs.onUpdated.addListener((tabId, change) => {
    // Loading alone also occurs for same-document History API updates. Only URL
    // changes advance the route generation; main_frame requests discard new documents.
    if (change.url) {
        navigationByTab.set(tabId, (navigationByTab.get(tabId) || 0) + 1);
        const navigation = navigationByTab.get(tabId);
        if (pendingCodeByTab[tabId]) {
            rebindSubmissionCapture(pendingCodeByTab[tabId], change.url, navigation, tabId);
        }
        for (const capture of syncCapturesByRequestId.values()) {
            if (capture.tabId === tabId) {
                rebindSubmissionCapture(capture, change.url, navigation, tabId);
            }
        }
    }
    if (change.url || change.status === 'loading') {
        for (const [ticket, entry] of uploadTickets) {
            if (entry.tabId === tabId) uploadTickets.delete(ticket);
        }
    }
});
