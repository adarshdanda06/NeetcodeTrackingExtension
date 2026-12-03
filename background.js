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
const SAVE_QUEUE_KEY = 'saveReservationsV1';
const SAVE_DEADLINE_MS = 30000;
const saveReservations = [];
const retiredCaptures = [];
const saveWaiters = new Map();
const matchingRequests = new Map();
const pendingRetirements = new Set();
let drainingSaves = false;
let queueTimer;
let queuePersistence = Promise.resolve();
let queueStored = false;
let matchingBlocked = false;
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
    SAVE_CANCELLED: 'This save was cancelled. Click the extension to save the current editor.',
    SAVE_UNCONFIRMED:
        'A previous save could not be confirmed. Check your repository before saving again.',
    SAVE_EXPIRED: 'Automatic save timed out. Click the extension to save the current editor.',
    SAVE_AMBIGUOUS: 'Could not match this submission safely. Click the extension to save it.',
    SAVE_QUEUE_FULL: 'Too many saves are waiting. Wait before saving again.',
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
    matchingRequests.clear();
    cancelReservations(() => true, 'SETTINGS_CHANGED');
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

// Reservations are separate from operationQueue: waiting for a webRequest event must
// never hold the mutex used to process Options messages or actual GitHub writes.
const restorationRevision = settingsRevision;
const saveQueueReady = storageReady
    .then(async available => {
        if (!available) return;
        const stored = (await chrome.storage.session.get(SAVE_QUEUE_KEY))[SAVE_QUEUE_KEY];
        if (!stored || stored.version !== 1 || !Array.isArray(stored.entries)) return;
        queueStored = true;
        // History belongs to the browser document/session, not the credential generation.
        // Load it even when settings or Lock have invalidated every saved task.
        matchingBlocked ||= stored.matchingBlocked === true;
        for (const retired of stored.retired || []) rememberRetiredFingerprint(retired);
        const record = await readRecord();
        if (
            !record ||
            stored.generation !== record.recordGeneration ||
            stored.sessionGeneration !== record.sessionGeneration
        ) {
            await retireRestoredCaptures(stored.entries);
            return;
        }
        const restored = [];
        for (const entry of stored.entries.slice(0, 128)) {
            if (!entry || typeof entry.id !== 'string' || !Number.isInteger(entry.tabId)) continue;
            // A worker may have died after dispatching publication. Never blindly replay it.
            if (entry.state === 'saving') {
                rememberCancelledCapture(entry.capture, entry.tabId);
                void notifySave(entry, 'SAVE_UNCONFIRMED');
                continue;
            }
            if (!['waiting', 'capturing', 'ready'].includes(entry.state)) continue;
            if ((navigationByTab.get(entry.tabId) || 0) !== 0) continue;
            try {
                const tab = await chrome.tabs.get(entry.tabId);
                if (!entry.pageUrl || tab.url !== entry.pageUrl || !entry.documentId) continue;
                const response = await sendToTab(
                    entry.tabId,
                    { type: 'PAGE_READY' },
                    entry.documentId,
                );
                if (response?.ready !== true) continue;
            } catch {
                continue;
            }
            restored.push(entry);
        }
        // Settings/lock and navigation events can arrive during the async probes.
        // Nothing from the old snapshot may be installed after those invalidations.
        if (settingsRevision !== restorationRevision) {
            await retireRestoredCaptures(stored.entries);
            return;
        }
        const valid = restored.filter(entry => (navigationByTab.get(entry.tabId) || 0) === 0);
        for (const entry of stored.entries) {
            if (!valid.includes(entry)) rememberCancelledCapture(entry.capture, entry.tabId);
        }
        for (const entry of valid) {
            entry.revision = settingsRevision;
            entry.restored = true;
            if (entry.authorization) entry.authorization.revision = settingsRevision;
            if (entry.capture) {
                entry.capture.pageUrl = Promise.resolve(entry.pageUrl);
                entry.capture.initialBinding = { pending: false, destinations: [] };
                entry.capture.reservationId = entry.id;
                entry.capture.navigation = navigationByTab.get(entry.tabId) || 0;
                pendingCodeByTab[entry.tabId] = entry.capture;
                if (entry.capture.syncRequestId) {
                    syncCapturesByRequestId.set(entry.capture.syncRequestId, entry.capture);
                }
            }
            if (entry.ticketKey && entry.authorization) {
                uploadTickets.set(entry.ticketKey, entry.authorization);
            }
        }
        saveReservations.unshift(...valid);
        // New events can reserve while the restore probes are pending. Preserve FIFO
        // while enforcing the same aggregate admission limits after the merge.
        while (saveReservations.length > 128 || queueByteSize() > 4 * 1048576) {
            cancelReservation(saveReservations.pop(), 'SAVE_QUEUE_FULL');
        }
        await Promise.all([...pendingRetirements]);
    })
    .catch(() => {
        storageBlocked = true;
    });
void saveQueueReady.then(() => {
    expireSaveReservations();
});

function reservation(id) {
    return saveReservations.find(entry => entry.id === id);
}

function persistSaveQueue() {
    queuePersistence = queuePersistence
        .then(async () => {
            await saveQueueReady;
            await ensureStorage();
            const record = await readRecord();
            // Cancellation may occur during the settings read or another digest wait.
            // Publish no checkpoint between deleting a capture and recording its history.
            while (pendingRetirements.size) {
                await Promise.all([...pendingRetirements]);
            }
            if (!saveReservations.length && !retiredCaptures.length && !matchingBlocked) {
                if (queueStored) {
                    await storageAction(() => chrome.storage.session.remove(SAVE_QUEUE_KEY));
                }
                queueStored = false;
                return;
            }
            const entries = saveReservations.map(entry => {
                const { capture, ...rest } = entry;
                return {
                    ...rest,
                    ...(capture
                        ? { capture: { ...capture, pageUrl: undefined, initialBinding: undefined } }
                        : {}),
                };
            });
            await storageAction(() =>
                chrome.storage.session.set({
                    [SAVE_QUEUE_KEY]: {
                        version: 1,
                        generation: record?.recordGeneration,
                        sessionGeneration: record?.sessionGeneration,
                        entries,
                        retired: retiredCaptures.map(entry => ({ ...entry })),
                        matchingBlocked,
                    },
                }),
            );
            queueStored = true;
        })
        .catch(() => {
            storageBlocked = true;
            for (const entry of saveReservations) {
                saveWaiters.get(entry.id)?.(publicError({ publicCode: 'STORAGE_UNAVAILABLE' }));
            }
            saveWaiters.clear();
            saveReservations.length = 0;
        });
    return queuePersistence;
}

function queueByteSize(extra) {
    return new TextEncoder().encode(JSON.stringify([saveReservations, extra])).byteLength;
}

function reserveSave(tabId, automatic = false) {
    expireSaveReservations();
    if (saveReservations.length >= 128) fail('SAVE_QUEUE_FULL');
    const entry = {
        id: VaultCrypto.pack(VaultCrypto.random(16)),
        tabId,
        automatic,
        created: Date.now(),
        deadline: Date.now() + SAVE_DEADLINE_MS,
        state: automatic ? 'waiting' : 'capturing',
        revision: settingsRevision,
    };
    saveReservations.push(entry);
    scheduleQueueDeadline();
    return entry;
}

function scheduleQueueDeadline() {
    if (queueTimer !== undefined) clearTimeout(queueTimer);
    const deadlines = saveReservations
        .filter(entry => entry.deadline !== null)
        .map(entry => entry.deadline);
    if (!deadlines.length) return;
    queueTimer = setTimeout(
        expireSaveReservations,
        Math.max(0, Math.min(...deadlines) - Date.now()),
    );
    queueTimer?.unref?.(); // Node harness only; browsers return numeric timer IDs.
}

async function notifySave(entry, code) {
    await sendToTab(
        entry.tabId,
        { type: 'SAVE_BLOCKED', error: publicError({ publicCode: code }).error },
        entry.documentId,
    ).catch(() => {});
}

function rememberRetiredFingerprint(retired) {
    if (
        retiredCaptures.some(
            entry =>
                entry.tabId === retired.tabId &&
                entry.documentId === retired.documentId &&
                entry.fingerprint === retired.fingerprint,
        )
    ) {
        return;
    }
    if (retiredCaptures.length >= 128) {
        matchingBlocked = true;
        return;
    }
    retiredCaptures.push(retired);
}

function rememberCancelledCapture(capture, tabId) {
    if (!capture) return;
    const pending = captureFingerprint(capture)
        .then(fingerprint => {
            rememberRetiredFingerprint({ tabId, documentId: capture.documentId, fingerprint });
        })
        .catch(() => {
            matchingBlocked = true;
        })
        .finally(() => {
            pendingRetirements.delete(pending);
            void persistSaveQueue();
        });
    pendingRetirements.add(pending);
}

async function retireRestoredCaptures(entries) {
    for (const entry of entries) rememberCancelledCapture(entry?.capture, entry?.tabId);
    await Promise.all([...pendingRetirements]);
}

function retireCapture(entry) {
    if (!entry.capture) return;
    // All cancellation paths leave document-scoped history, including credential
    // changes and navigation. A late retry may have a different request ID.
    if (entry.state === 'cancelled') rememberCancelledCapture(entry.capture, entry.tabId);
    if (pendingCodeByTab[entry.tabId]?.reservationId === entry.id) {
        delete pendingCodeByTab[entry.tabId];
    }
    if (entry.capture.syncRequestId) {
        syncCapturesByRequestId.delete(entry.capture.syncRequestId);
        matchingRequests.delete(entry.capture.syncRequestId);
    }
    delete entry.capture;
}

function cancelReservation(entry, code = 'SAVE_CANCELLED', notify = true) {
    if (!entry || entry.state === 'cancelled') return;
    if (entry.publicationStarted) code = 'SAVE_UNCONFIRMED';
    entry.state = 'cancelled';
    entry.errorCode = code;
    entry.deadline = null;
    retireCapture(entry);
    delete entry.payload;
    delete entry.sender;
    if (entry.ticketKey) uploadTickets.delete(entry.ticketKey);
    saveWaiters.get(entry.id)?.(publicError({ publicCode: code }));
    saveWaiters.delete(entry.id);
    if (notify) void notifySave(entry, code);
}

function cancelReservations(predicate, code) {
    for (const entry of saveReservations) if (predicate(entry)) cancelReservation(entry, code);
    void persistSaveQueue();
    void drainSaveQueue();
}

function expireSaveReservations() {
    for (const entry of saveReservations) {
        if (entry.deadline !== null && Date.now() >= entry.deadline) {
            cancelReservation(entry, 'SAVE_EXPIRED');
        }
    }
    scheduleQueueDeadline();
    void persistSaveQueue();
    void drainSaveQueue();
}

async function drainSaveQueue() {
    await saveQueueReady;
    if (drainingSaves) return;
    drainingSaves = true;
    try {
        while (saveReservations.length) {
            const entry = saveReservations[0];
            if (entry.state === 'cancelled') {
                saveReservations.shift();
                continue;
            }
            if (entry.state !== 'ready') break;
            entry.state = 'saving';
            await persistSaveQueue();
            let result;
            try {
                result = await serialize(() =>
                    uploadProblem(
                        entry.payload,
                        entry.revision,
                        null,
                        entry.sender,
                        entry.authorization,
                    ),
                );
            } catch (error) {
                result = publicError(error);
            }
            saveWaiters.get(entry.id)?.(result);
            saveWaiters.delete(entry.id);
            if (entry.restored) {
                if (result.ok) {
                    void sendToTab(
                        entry.tabId,
                        { type: 'SAVE_FINISHED', unchanged: result.unchanged },
                        entry.documentId,
                    ).catch(() => {});
                } else void notifySave(entry, result.error.code);
            }
            retireCapture(entry);
            if (saveReservations[0] === entry) saveReservations.shift();
            await persistSaveQueue();
        }
    } finally {
        drainingSaves = false;
        scheduleQueueDeadline();
    }
}

async function queueUpload(payload, revision, uploadTicket, sender) {
    await saveQueueReady;
    await ensureStorage();
    const settings = await getUnlockedSettings();
    checkRevision(revision);
    const ticket = consumeUploadTicket(uploadTicket, sender, settings);
    const entry = reservation(ticket.reservationId);
    if (!entry || entry.state !== 'capturing') fail('SAVE_CANCELLED');
    try {
        validateUploadPayload(payload);
    } catch (error) {
        cancelReservation(entry, 'INVALID_UPLOAD', false);
        void drainSaveQueue();
        throw error;
    }
    entry.payload = structuredClone(payload);
    entry.sender = {
        id: sender.id,
        url: sender.url,
        origin: sender.origin,
        frameId: sender.frameId,
        documentId: sender.documentId,
        tab: { id: sender.tab.id, url: sender.tab.url },
    };
    entry.documentId = sender.documentId || entry.documentId;
    if (queueByteSize(payload) > 4 * 1048576) {
        cancelReservation(entry, 'SAVE_QUEUE_FULL', false);
        void persistSaveQueue();
        void drainSaveQueue();
        fail('SAVE_QUEUE_FULL');
    }
    entry.authorization = ticket;
    entry.state = 'ready';
    entry.deadline = null;
    const result = new Promise(resolve => saveWaiters.set(entry.id, resolve));
    await persistSaveQueue();
    void drainSaveQueue();
    return result;
}

async function issueUploadTicket(tabId, pageUrl = null, documentId = null, reservationId = null) {
    const revision = settingsRevision;
    const navigation = navigationByTab.get(tabId) || 0;
    const settings = await getUnlockedSettings();
    checkRevision(revision);
    if (navigation !== (navigationByTab.get(tabId) || 0)) fail('PAGE_CHANGED');
    if (reservationId && !reservation(reservationId)) fail('SAVE_CANCELLED');
    for (const [key, entry] of uploadTickets) {
        if (entry.expires < Date.now()) uploadTickets.delete(key);
    }
    if (uploadTickets.size >= 128) uploadTickets.delete(uploadTickets.keys().next().value);
    const ticket = VaultCrypto.pack(VaultCrypto.random(16));
    uploadTickets.set(ticket, {
        tabId,
        pageUrl,
        documentId,
        reservationId,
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
    const pending = reservation(entry.reservationId);
    if (!pending || pending.state === 'cancelled') fail('SAVE_CANCELLED');
    if (pending.deadline !== null && Date.now() >= pending.deadline) {
        cancelReservation(pending, 'SAVE_EXPIRED', false);
        void drainSaveQueue();
        fail('SAVE_EXPIRED');
    }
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

async function uploadProblem(payload, revision, uploadTicket, sender, authorization = null) {
    validateUploadPayload(payload);
    const settings = await getUnlockedSettings();
    checkRevision(revision);
    const ticket = authorization || consumeUploadTicket(uploadTicket, sender, settings);
    if (
        ticket.vaultId !== settings.vaultId ||
        ticket.sessionGeneration !== settings.sessionGeneration
    ) {
        fail('SETTINGS_CHANGED');
    }
    const checkSave = () => {
        const entry = reservation(ticket.reservationId);
        if (!entry || entry.state === 'cancelled') fail(entry?.errorCode || 'SAVE_CANCELLED');
    };
    const repo = repositoryPath(settings);
    const request = async (path, method = 'GET', body, refUpdate = false) => {
        checkRevision(revision);
        checkSave();
        if (method === 'PATCH') reservation(ticket.reservationId).publicationStarted = true;
        const response = await githubRequest(
            settings,
            `${repo}${path}`,
            { method, ...(body ? { body: JSON.stringify(body) } : {}) },
            revision,
            refUpdate,
        );
        // Recheck across network waits, but do not label an already-published PATCH cancelled.
        if (method !== 'PATCH') checkSave();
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
            return queueUpload(message.payload, revision, message.uploadTicket, sender);
        case 'CANCEL_SAVE': {
            const ticket = uploadTickets.get(message.uploadTicket);
            if (ticket?.tabId !== sender.tab.id) fail('UNAUTHORIZED');
            consumeUploadTicket(message.uploadTicket, sender, await getUnlockedSettings());
            cancelReservation(reservation(ticket.reservationId), 'SAVE_CANCELLED', false);
            void persistSaveQueue();
            void drainSaveQueue();
            return { ok: true };
        }
        case 'OPEN_SETTINGS':
            await chrome.runtime.openOptionsPage();
            return { ok: true };
    }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const type = message?.type;
    if (
        !OPTIONS_OPERATIONS.has(type) &&
        !['UPLOAD_PROBLEM', 'OPEN_SETTINGS', 'GET_EDITOR_CODE', 'CANCEL_SAVE'].includes(type)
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
    const execute = () => handleMessage(message, sender, revision);
    const result = ['UPLOAD_PROBLEM', 'GET_EDITOR_CODE', 'CANCEL_SAVE'].includes(type)
        ? execute()
        : serialize(execute);
    result.then(sendResponse, error => sendResponse(publicError(error)));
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

function requestEndpoint(details, endpoint) {
    try {
        return new URL(details.url).pathname === `/api/${endpoint}`;
    } catch {
        return false;
    }
}

function submissionLanguage(value) {
    if (typeof value !== 'string') return null;
    const language = value.trim().toLowerCase();
    const aliases = {
        python3: 'python',
        javascript: 'javascript',
        js: 'javascript',
        ts: 'typescript',
        'c++': 'cpp',
        'c#': 'csharp',
        golang: 'go',
        'f#': 'fsharp',
        shell: 'bash',
    };
    return aliases[language] || language;
}

async function captureFingerprint(capture) {
    return VaultCrypto.pack(
        new Uint8Array(
            await crypto.subtle.digest(
                'SHA-256',
                new TextEncoder().encode(
                    JSON.stringify([
                        capture.title,
                        submissionLanguage(capture.language),
                        capture.code,
                    ]),
                ),
            ),
        ),
    );
}

async function matchSubmission(details, data) {
    await saveQueueReady;
    expireSaveReservations();
    const candidates = saveReservations.filter(
        entry =>
            entry.state === 'waiting' &&
            entry.capture &&
            !entry.capture.syncRequestId &&
            entry.tabId === details.tabId &&
            entry.capture.documentId === details.documentId &&
            entry.capture.title === data.problemId &&
            entry.capture.code === data.code &&
            (!submissionLanguage(data.language) ||
                !submissionLanguage(entry.capture.language) ||
                submissionLanguage(entry.capture.language) === submissionLanguage(data.language)),
    );
    if (!candidates.length) return;
    await Promise.all([...pendingRetirements]);
    const originalCapture = candidates[0].capture;
    if (!originalCapture) return;
    const fingerprint = await captureFingerprint(originalCapture);
    if (candidates[0].capture !== originalCapture || candidates[0].state !== 'waiting') return;
    const retired = retiredCaptures.some(
        entry =>
            entry.tabId === details.tabId &&
            entry.documentId === details.documentId &&
            entry.fingerprint === fingerprint,
    );
    if (
        !submissionLanguage(data.language) ||
        !submissionLanguage(candidates[0].capture.language) ||
        candidates.length !== 1 ||
        retired ||
        matchingBlocked
    ) {
        for (const entry of candidates) cancelReservation(entry, 'SAVE_AMBIGUOUS');
        void persistSaveQueue();
        void drainSaveQueue();
        return;
    }
    const entry = candidates[0];
    if (
        entry.state !== 'waiting' ||
        !entry.capture ||
        entry.capture.syncRequestId ||
        Date.now() >= entry.deadline
    ) {
        return;
    }
    entry.capture.syncRequestId = details.requestId;
    syncCapturesByRequestId.set(details.requestId, entry.capture);
    await persistSaveQueue();
}

chrome.webRequest.onBeforeRequest.addListener(
    details => {
        if (details.type === 'main_frame' && details.tabId >= 0) {
            discardTabCaptures(details.tabId);
            return;
        }
        if (details.frameId !== 0 || details.tabId < 0 || !details.documentId) return;
        if (requestEndpoint(details, 'githubFunctionHttp')) {
            try {
                const data = readRequestData(details);
                if (
                    details.method !== 'POST' ||
                    data?.functionId !== 'commitToGitHub' ||
                    typeof details.requestId !== 'string'
                ) {
                    return;
                }
                if (
                    matchingRequests.has(details.requestId) ||
                    syncCapturesByRequestId.has(details.requestId)
                ) {
                    return;
                }
                if (matchingRequests.size >= 128) return;
                const matching = matchSubmission(details, data).catch(() => {});
                matchingRequests.set(details.requestId, matching);
            } catch {
                /* Malformed requests never release a reservation. */
            }
            return;
        }
        if (!requestEndpoint(details, 'executeCodeFunctionHttp')) return;
        try {
            const data = readRequestData(details);
            if (
                typeof data?.problemId !== 'string' ||
                !data.problemId ||
                typeof data.rawCode !== 'string' ||
                new TextEncoder().encode(data.rawCode).byteLength > 1048576
            ) {
                return;
            }
            if (queueByteSize(data.rawCode) > 4 * 1048576) fail('SAVE_QUEUE_FULL');
            const entry = reserveSave(details.tabId, true);
            entry.documentId = details.documentId;
            const navigation = navigationByTab.get(details.tabId) || 0;
            const initialBinding = { pending: true, destinations: [] };
            const capture = {
                initialBinding,
                tabId: details.tabId,
                documentId: details.documentId,
                title: data.problemId,
                code: data.rawCode,
                language: data.language ?? data.lang ?? null,
                navigation,
                sequence: ++captureSequence,
                reservationId: entry.id,
                executionRequestId: details.requestId,
            };
            entry.capture = capture;
            capture.pageUrl = chrome.tabs
                .get(details.tabId)
                .then(tab => {
                    const currentNavigation = navigationByTab.get(details.tabId) || 0;
                    const destination = initialBinding.destinations[0];
                    const key = submissionRouteKey(tab.url);
                    const provenTransition =
                        initialBinding.destinations.length === 1 &&
                        currentNavigation === navigation + 1 &&
                        tab.url !== destination &&
                        key &&
                        key === submissionRouteKey(destination);
                    return (navigation === currentNavigation || provenTransition) &&
                        isProblemSender({ id: chrome.runtime.id, tab, url: tab.url, frameId: 0 })
                        ? tab.url
                        : null;
                })
                .catch(() => null)
                .finally(() => {
                    initialBinding.pending = false;
                });
            pendingCodeByTab[details.tabId] = capture;
            void capture.pageUrl.then(pageUrl => {
                if (!pageUrl) cancelReservation(entry, 'PAGE_CHANGED');
                entry.pageUrl = pageUrl;
                void persistSaveQueue();
                void drainSaveQueue();
            });
        } catch (error) {
            if (error.publicCode) {
                void notifySave(
                    { tabId: details.tabId, documentId: details.documentId },
                    error.publicCode,
                );
            }
        }
    },
    { urls: ['https://neetcode.io/*'] },
    ['requestBody'],
);

async function sendToTab(tabId, message, documentId = null) {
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

async function failObservedRequest(details) {
    await saveQueueReady;
    await matchingRequests.get(details.requestId);
    for (const entry of saveReservations) {
        if (
            entry.capture &&
            entry.tabId === details.tabId &&
            entry.documentId === details.documentId &&
            (entry.capture.syncRequestId === details.requestId ||
                entry.capture.executionRequestId === details.requestId)
        ) {
            cancelReservation(entry, 'SAVE_CANCELLED');
        }
    }
    matchingRequests.delete(details.requestId);
    void persistSaveQueue();
    void drainSaveQueue();
}

chrome.webRequest.onCompleted.addListener(
    async details => {
        if (!(details.statusCode >= 200 && details.statusCode < 300)) {
            await failObservedRequest(details);
            return;
        }
        if (!requestEndpoint(details, 'githubFunctionHttp')) return;
        await saveQueueReady;
        await matchingRequests.get(details.requestId);
        matchingRequests.delete(details.requestId);
        const stored = syncCapturesByRequestId.get(details.requestId);
        if (!stored || stored.tabId !== details.tabId || details.documentId !== stored.documentId) {
            return;
        }
        syncCapturesByRequestId.delete(details.requestId);
        const entry = reservation(stored.reservationId);
        if (!entry || entry.state !== 'waiting') return;
        if (Date.now() >= entry.deadline) {
            cancelReservation(entry, 'SAVE_EXPIRED');
            void drainSaveQueue();
            return;
        }
        entry.state = 'capturing';
        // Upstream success met the30s deadline; extraction has its own bounded wait.
        entry.deadline = Date.now() + SAVE_DEADLINE_MS;
        try {
            const pageUrl = await stored.pageUrl;
            if (!pageUrl || stored.navigation !== (navigationByTab.get(details.tabId) || 0)) {
                fail('PAGE_CHANGED');
            }
            const uploadTicket = await issueUploadTicket(
                details.tabId,
                pageUrl,
                stored.documentId,
                entry.id,
            );
            entry.ticketKey = uploadTicket;
            entry.authorization = uploadTickets.get(uploadTicket);
            await persistSaveQueue();
            await ensurePageReceiver(details.tabId, stored.documentId);
            if (stored.navigation !== (navigationByTab.get(details.tabId) || 0)) {
                fail('PAGE_CHANGED');
            }
            const response = await sendToTab(
                details.tabId,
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
            if (response?.reason === 'PAGE_CHANGED') {
                cancelReservation(entry, 'PAGE_CHANGED', false);
                void persistSaveQueue();
                void drainSaveQueue();
                return;
            }
            if (response?.accepted !== true) fail('PAGE_UNAVAILABLE');
        } catch (error) {
            if (
                ['VAULT_LOCKED', 'NOT_CONFIGURED', 'STORAGE_UNAVAILABLE'].includes(error.publicCode)
            ) {
                await ensurePageReceiver(details.tabId, stored.documentId).catch(() => {});
            }
            cancelReservation(entry, error.publicCode || 'PAGE_UNAVAILABLE');
            void persistSaveQueue();
            void drainSaveQueue();
        }
        scheduleQueueDeadline();
    },
    { urls: ['https://neetcode.io/api/*'] },
);

chrome.webRequest.onErrorOccurred.addListener(
    details => failObservedRequest(details).catch(() => {}),
    { urls: ['https://neetcode.io/api/*'] },
);

chrome.action.onClicked.addListener(async tab => {
    lastActionNotice = '';
    let entry;
    try {
        if (!isProblemSender({ id: chrome.runtime.id, tab, url: tab.url, frameId: 0 })) {
            lastActionNotice = 'Open a NeetCode problem page, then click the extension to save it.';
            await chrome.runtime.openOptionsPage();
            return;
        }
        entry = reserveSave(tab.id);
        entry.pageUrl = tab.url;
        await saveQueueReady;
        const uploadTicket = await issueUploadTicket(tab.id, tab.url, null, entry.id);
        entry.ticketKey = uploadTicket;
        entry.authorization = uploadTickets.get(uploadTicket);
        await persistSaveQueue();
        await ensurePageReceiver(tab.id);
        const response = await sendToTab(tab.id, {
            type: 'MANUAL_TRIGGER',
            uploadTicket,
            pageUrl: tab.url,
        });
        if (response?.reason === 'PAGE_CHANGED') fail('PAGE_CHANGED');
        if (response?.accepted !== true) throw new Error('Save delivery was not acknowledged');
    } catch (error) {
        cancelReservation(entry, error.publicCode || 'SAVE_CANCELLED', false);
        void persistSaveQueue();
        void drainSaveQueue();
        lastActionNotice = error.publicCode
            ? ERROR_MESSAGES[error.publicCode]
            : 'The save could not be confirmed. Check your repository before trying again.';
        await chrome.runtime.openOptionsPage().catch(() => {});
    }
});

chrome.tabs.onRemoved.addListener(tabId => {
    delete pendingCodeByTab[tabId];
    navigationByTab.set(tabId, (navigationByTab.get(tabId) || 0) + 1);
    void saveQueueReady.then(() => navigationByTab.delete(tabId));
    cancelReservations(entry => entry.tabId === tabId, 'PAGE_CHANGED');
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

function rebindSubmissionCapture(capture, pageUrl, navigation, _tabId) {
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
            cancelReservation(reservation(capture.reservationId), 'PAGE_CHANGED');
            void persistSaveQueue();
            void drainSaveQueue();
            for (const [id, stored] of syncCapturesByRequestId) {
                if (stored === capture) syncCapturesByRequestId.delete(id);
            }
        }
        const entry = reservation(capture.reservationId);
        if (entry) entry.pageUrl = boundUrl;
        void persistSaveQueue();
        return boundUrl;
    });
}

function discardTabCaptures(tabId) {
    navigationByTab.set(tabId, (navigationByTab.get(tabId) || 0) + 1);
    delete pendingCodeByTab[tabId];
    cancelReservations(entry => entry.tabId === tabId, 'PAGE_CHANGED');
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
        for (const entry of saveReservations) {
            if (entry.tabId !== tabId) continue;
            if (entry.state === 'waiting' && entry.capture) {
                rebindSubmissionCapture(entry.capture, change.url, navigation, tabId);
            } else {
                cancelReservation(entry, 'PAGE_CHANGED');
            }
        }
        void persistSaveQueue();
        void drainSaveQueue();
    }
    if (change.url || change.status === 'loading') {
        for (const [ticket, entry] of uploadTickets) {
            if (entry.tabId === tabId) uploadTickets.delete(ticket);
        }
    }
});
