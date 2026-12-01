const test = require('node:test');
const assert = require('node:assert/strict');
const { workerFixture, configure } = require('./helpers/worker-harness.cjs');

const body = data => ({
    raw: [{ bytes: new TextEncoder().encode(JSON.stringify({ data })).buffer }],
});

test('concurrent sync matching cannot assign one execution to two requests', async () => {
    const f = workerFixture();
    await configure(f);
    const context = {
        tabId: 7,
        frameId: 0,
        documentId: 'synthetic-fifo-document',
        method: 'POST',
    };
    f.chrome.webRequest.onBeforeRequest.fire({
        ...context,
        requestId: 'synthetic-execution',
        url: 'https://neetcode.io/api/executeCodeFunctionHttp',
        requestBody: body({ problemId: 'two-sum', rawCode: 'synthetic code', lang: 'python' }),
    });
    for (const requestId of ['synthetic-sync-one', 'synthetic-sync-two']) {
        f.chrome.webRequest.onBeforeRequest.fire({
            ...context,
            requestId,
            url: 'https://neetcode.io/api/githubFunctionHttp',
            requestBody: body({
                functionId: 'commitToGitHub',
                problemId: 'two-sum',
                code: 'synthetic code',
                language: 'python',
            }),
        });
    }
    await f.evaluate('Promise.all([...matchingRequests.values()])');
    const assigned = f.evaluate('[...syncCapturesByRequestId.values()]');
    assert.ok(assigned.length <= 1, 'One execution must authorize at most one GitHub sync');
});

const { problemSender, payload } = require('./helpers/worker-harness.cjs');
const { gitRepository } = require('./helpers/git-repository.cjs');
const sender = { ...problemSender, documentId: 'synthetic-fifo-document' };
const context = { tabId: 7, frameId: 0, documentId: sender.documentId, method: 'POST' };
const flush = () => new Promise(resolve => setImmediate(resolve));

function execution(f, id, language = 'python', options = {}) {
    f.chrome.webRequest.onBeforeRequest.fire({
        ...context,
        documentId: options.documentId || context.documentId,
        requestId: id,
        url: 'https://neetcode.io/api/executeCodeFunctionHttp',
        requestBody: body({
            problemId: 'two-sum',
            rawCode: options.code || 'synthetic code',
            lang: language,
        }),
    });
}

async function sync(f, id, language = 'python', options = {}) {
    f.chrome.webRequest.onBeforeRequest.fire({
        ...context,
        documentId: options.documentId || context.documentId,
        requestId: id,
        url: 'https://neetcode.io/api/githubFunctionHttp',
        requestBody: body({
            functionId: 'commitToGitHub',
            problemId: 'two-sum',
            code: options.code || 'synthetic code',
            language,
        }),
    });
    await f.evaluate('Promise.all([...matchingRequests.values()])');
}

async function completed(f, id, options = {}) {
    await f.chrome.webRequest.onCompleted.fire({
        ...context,
        documentId: options.documentId || context.documentId,
        requestId: id,
        statusCode: 200,
        url: 'https://neetcode.io/api/githubFunctionHttp',
    });
}

async function manualTicket(f) {
    await f.chrome.action.onClicked.fire({ id: 7, url: sender.url });
    return f.sent.filter(([, message]) => message.type === 'MANUAL_TRIGGER').at(-1)[1].uploadTicket;
}

async function settle(f) {
    for (let i = 0; i < 12; i++) {
        await f.evaluate('queuePersistence');
        await flush();
    }
}

test('indistinguishable pending submissions fail closed instead of selecting one', async () => {
    const f = workerFixture();
    await configure(f);
    execution(f, 'first');
    execution(f, 'second');
    await sync(f, 'ambiguous');
    await completed(f, 'ambiguous');
    assert.equal(f.evaluate('syncCapturesByRequestId.size'), 0);
    assert.equal(
        f.sent.some(([, m]) => m.type === 'CODE_DATA'),
        false,
    );
    assert.ok(f.sent.some(([, m]) => m.error?.code === 'SAVE_AMBIGUOUS'));
    assert.equal(f.calls.length, 0);
});

test('a commit missing its language never acquires a capture with a known language', async () => {
    const f = workerFixture();
    await configure(f);
    execution(f, 'first');
    f.chrome.webRequest.onBeforeRequest.fire({
        ...context,
        requestId: 'omitted-language',
        url: 'https://neetcode.io/api/githubFunctionHttp',
        requestBody: body({
            functionId: 'commitToGitHub',
            problemId: 'two-sum',
            code: 'synthetic code',
        }),
    });
    await f.evaluate('Promise.all([...matchingRequests.values()])');
    assert.equal(f.evaluate('syncCapturesByRequestId.has("omitted-language")'), false);
    await f.request({ type: 'LOCK_VAULT' });
});

for (const elapsed of [29999, 30000, 30001]) {
    test(`automatic completion at ${elapsed}ms obeys the thirty-second boundary`, async () => {
        let now = 1000000;
        class Clock extends Date {
            static now() {
                return now;
            }
        }
        const f = workerFixture({ globals: { Date: Clock } });
        await configure(f);
        execution(f, 'execution');
        await sync(f, 'sync');
        now += elapsed;
        await completed(f, 'sync');
        assert.equal(
            f.sent.some(([, m]) => m.type === 'CODE_DATA'),
            elapsed < 30000,
        );
        if (elapsed >= 30000) assert.ok(f.sent.some(([, m]) => m.error?.code === 'SAVE_EXPIRED'));
        await f.request({ type: 'LOCK_VAULT' });
    });
}

test('a late cancelled execution cannot claim an identical newer capture', async () => {
    const f = workerFixture();
    await configure(f);
    execution(f, 'old');
    await f.chrome.webRequest.onErrorOccurred.fire({
        ...context,
        requestId: 'old',
        url: 'https://neetcode.io/api/executeCodeFunctionHttp',
    });
    execution(f, 'new');
    await sync(f, 'late-old-sync');
    await completed(f, 'late-old-sync');
    assert.equal(
        f.sent.some(([, m]) => m.type === 'CODE_DATA'),
        false,
    );
    assert.ok(f.sent.some(([, m]) => m.error?.code === 'SAVE_AMBIGUOUS'));
    assert.equal(f.calls.length, 0);
});

test('worker restoration keeps a ready later snapshot behind an earlier pending execution', async () => {
    const server = gitRepository();
    const f = workerFixture({ fetch: server.fetch });
    await configure(f);
    execution(f, 'earlier');
    const ticket = await manualTicket(f);
    void f.request({ type: 'UPLOAD_PROBLEM', uploadTicket: ticket, payload }, sender);
    await settle(f);
    assert.equal(server.publications, 0);
    const persisted = structuredClone(f.persisted);
    const restored = workerFixture({ persisted, fetch: server.fetch });
    await restored.evaluate('saveQueueReady');
    await settle(restored);
    assert.equal(server.publications, 0);
    await restored.chrome.webRequest.onErrorOccurred.fire({
        ...context,
        requestId: 'earlier',
        url: 'https://neetcode.io/api/executeCodeFunctionHttp',
    });
    await settle(restored);
    assert.equal(server.publications, 1);
    assert.ok(restored.sent.some(([, m]) => m.type === 'SAVE_FINISHED'));
    await f.request({ type: 'LOCK_VAULT' });
});

test('expired restored reservations are cleaned automatically without a new save', async () => {
    let now = 1000000;
    class Clock extends Date {
        static now() {
            return now;
        }
    }
    const f = workerFixture({ globals: { Date: Clock } });
    await configure(f);
    execution(f, 'expired');
    await settle(f);
    const persisted = structuredClone(f.persisted);
    now += 30001;
    const restored = workerFixture({ persisted, globals: { Date: Clock } });
    await restored.evaluate('saveQueueReady');
    await settle(restored);
    assert.equal(restored.evaluate('saveReservations.length'), 0);
    assert.equal(restored.calls.length, 0);
    assert.ok(restored.sent.some(([, m]) => m.error?.code === 'SAVE_EXPIRED'));
    await f.request({ type: 'LOCK_VAULT' });
});

test('a saved publication-in-progress marker is never replayed after restoration', async () => {
    const f = workerFixture();
    await configure(f);
    execution(f, 'uncertain');
    await settle(f);
    const persisted = structuredClone(f.persisted);
    persisted.session.saveReservationsV1.entries[0].state = 'saving';
    const restored = workerFixture({ persisted });
    await restored.evaluate('saveQueueReady');
    await settle(restored);
    assert.equal(restored.evaluate('saveReservations.length'), 0);
    assert.equal(restored.calls.length, 0);
    assert.ok(restored.sent.some(([, m]) => m.error?.code === 'SAVE_UNCONFIRMED'));
    await f.request({ type: 'LOCK_VAULT' });
});

test('a foreign tab cannot cancel a save using another tabs upload ticket', async () => {
    const f = workerFixture();
    await configure(f);
    const uploadTicket = await manualTicket(f);
    const rejected = await f.request(
        { type: 'CANCEL_SAVE', uploadTicket },
        {
            ...sender,
            tab: { id: 8, url: sender.url },
        },
    );
    assert.equal(rejected.error.code, 'UNAUTHORIZED');
    assert.equal(
        (await f.request({ type: 'UPLOAD_PROBLEM', uploadTicket, payload }, sender)).ok,
        true,
    );
});

test('a restored capture cannot cross a document replacement at the same problem URL', async () => {
    const f = workerFixture();
    await configure(f);
    execution(f, 'old-document');
    await settle(f);
    const restored = workerFixture({ persisted: structuredClone(f.persisted) });
    restored.chrome.tabs.sendMessage = async (_tabId, _message, options) => {
        assert.equal(options.documentId, sender.documentId);
        throw new Error('Synthetic original document no longer exists');
    };
    await restored.evaluate('saveQueueReady');
    await settle(restored);
    assert.equal(restored.evaluate('saveReservations.length'), 0);
    assert.equal(restored.calls.length, 0);
    await f.request({ type: 'LOCK_VAULT' });
});

test('restoration rejects a queue saved for an older settings generation', async () => {
    const f = workerFixture();
    await configure(f);
    execution(f, 'old-settings');
    await settle(f);
    const persisted = structuredClone(f.persisted);
    persisted.session.saveReservationsV1.generation = 'synthetic-obsolete-generation';
    const restored = workerFixture({ persisted });
    await restored.evaluate('saveQueueReady');
    await settle(restored);
    assert.equal(restored.evaluate('saveReservations.length'), 0);
    assert.equal(restored.calls.length, 0);
    await f.request({ type: 'LOCK_VAULT' });
});

for (const cancellation of ['lock', 'clear', 'navigation']) {
    test(`a deferred restore cannot revive pending work after ${cancellation}`, async () => {
        const f = workerFixture();
        await configure(f);
        execution(f, 'pre-cancellation');
        await settle(f);
        const restored = workerFixture({ persisted: structuredClone(f.persisted) });
        let resumeLookup;
        let markStarted;
        const lookupStarted = new Promise(resolve => {
            markStarted = resolve;
        });
        restored.chrome.tabs.get = () => {
            markStarted();
            return new Promise(resolve => {
                resumeLookup = resolve;
            });
        };
        await lookupStarted;
        if (cancellation === 'navigation') {
            restored.chrome.tabs.onUpdated.fire(7, {
                url: 'https://neetcode.io/problems/other-problem',
            });
        } else {
            const type = cancellation === 'lock' ? 'LOCK_VAULT' : 'CLEAR_SETTINGS';
            assert.equal((await restored.request({ type })).ok, true);
        }
        // A browser lookup started before cancellation can resolve with its old snapshot.
        resumeLookup({ id: 7, url: sender.url });
        await restored.evaluate('saveQueueReady');
        await settle(restored);
        assert.equal(
            restored.evaluate('saveReservations.length'),
            0,
            'Cancelled work must not be restored',
        );
        if (cancellation === 'lock') {
            const { proof } = require('./helpers/worker-harness.cjs');
            const begin = await restored.request({ type: 'BEGIN_VAULT_UNLOCK' });
            assert.equal(
                (
                    await restored.request({
                        type: 'COMPLETE_VAULT_UNLOCK',
                        unlockProof: await proof(restored, begin.ceremony),
                    })
                ).ok,
                true,
            );
        } else if (cancellation === 'clear') {
            await settle(restored);
            assert.equal(
                JSON.stringify(restored.persisted).includes('synthetic code'),
                false,
                'Clearing settings retains only fingerprints, not cancelled solution text',
            );
            await configure(restored);
        } else {
            restored.chrome.tabs.onUpdated.fire(7, { url: sender.url });
        }
        restored.chrome.tabs.get = async id => ({ id, url: sender.url });
        execution(restored, 'new-identical-after-deferred-cancellation');
        await sync(restored, 'late-pre-cancellation-sync');
        await completed(restored, 'late-pre-cancellation-sync');
        assert.equal(
            restored.sent.some(([, message]) => message.type === 'CODE_DATA'),
            false,
        );
        assert.ok(restored.sent.some(([, message]) => message.error?.code === 'SAVE_AMBIGUOUS'));
        assert.equal(restored.calls.length, 0);
        await f.request({ type: 'LOCK_VAULT' });
    });
}

async function unlock(f) {
    const { proof } = require('./helpers/worker-harness.cjs');
    const begin = await f.request({ type: 'BEGIN_VAULT_UNLOCK' });
    assert.equal(begin.ok, true);
    const result = await f.request({
        type: 'COMPLETE_VAULT_UNLOCK',
        unlockProof: await proof(f, begin.ceremony),
    });
    assert.equal(result.ok, true);
}

async function assertUnambiguousSuccess(f, server, id, options = {}) {
    execution(f, `execution-${id}`, 'python', options);
    await sync(f, `sync-${id}`, 'python', options);
    await completed(f, `sync-${id}`, options);
    const message = f.sent.filter(([, entry]) => entry.type === 'CODE_DATA').at(-1)?.[1];
    assert.ok(message, 'A distinguishable new execution should remain usable');
    assert.equal(message.code, options.code || 'synthetic code');
    const result = await f.request(
        {
            type: 'UPLOAD_PROBLEM',
            uploadTicket: message.uploadTicket,
            payload: {
                ...payload,
                files: payload.files.map(file =>
                    file.kind === 'solution' ? { ...file, content: message.code } : file,
                ),
            },
        },
        { ...sender, documentId: options.documentId || sender.documentId },
    );
    assert.equal(result.ok, true);
    assert.equal(server.files[`${payload.category}/${payload.title}/solution.py`], message.code);
}

for (const boundary of ['lock and unlock', 'settings change', 'navigation away and back']) {
    test(`a late sync cannot claim an identical newer capture after ${boundary}`, async () => {
        const server = gitRepository();
        const f = workerFixture({ fetch: server.fetch });
        await configure(f);
        execution(f, 'old-execution');
        await settle(f);
        if (boundary === 'navigation away and back') {
            f.chrome.tabs.onUpdated.fire(7, { url: 'https://neetcode.io/problems/other-problem' });
            await settle(f);
            f.chrome.tabs.onUpdated.fire(7, { url: sender.url });
        } else if (boundary === 'settings change') {
            const { fields } = require('./helpers/worker-harness.cjs');
            const summary = await f.request({ type: 'GET_SETTINGS' });
            const saved = await f.request({
                type: 'SAVE_SETTINGS',
                settings: { ...fields, token: '', committerName: 'Changed synthetic committer' },
                expectedVersion: summary.settings.recordGeneration,
            });
            assert.equal(saved.ok, true);
            await unlock(f);
        } else {
            assert.equal((await f.request({ type: 'LOCK_VAULT' })).ok, true);
            await unlock(f);
        }
        execution(f, 'new-identical-execution');
        await sync(f, 'late-old-sync');
        await completed(f, 'late-old-sync');
        assert.equal(
            f.sent.some(([, message]) => message.type === 'CODE_DATA'),
            false,
            'The old cancelled request must not authorize the new execution',
        );
        assert.ok(f.sent.some(([, message]) => message.error?.code === 'SAVE_AMBIGUOUS'));
        assert.equal(server.publications, 0);
        await assertUnambiguousSuccess(f, server, 'different-code', {
            code: 'different synthetic code',
        });
        // The old document's ambiguity history must not disable a replacement document.
        f.chrome.webRequest.onBeforeRequest.fire({
            tabId: 7,
            type: 'main_frame',
            url: sender.url,
        });
        await settle(f);
        await assertUnambiguousSuccess(f, server, 'new-document', {
            documentId: 'replacement-fifo-document',
        });
        assert.equal(server.publications, 2);
    });
}

test('worker restart while locked preserves protection against late pre-lock syncs', async () => {
    const f = workerFixture();
    await configure(f);
    execution(f, 'before-lock');
    await settle(f);
    assert.equal((await f.request({ type: 'LOCK_VAULT' })).ok, true);
    await settle(f);
    const restored = workerFixture({ persisted: structuredClone(f.persisted) });
    await restored.evaluate('saveQueueReady');
    await settle(restored);
    await unlock(restored);
    execution(restored, 'after-restart');
    await sync(restored, 'late-before-lock-sync');
    await completed(restored, 'late-before-lock-sync');
    assert.equal(
        restored.sent.some(([, message]) => message.type === 'CODE_DATA'),
        false,
    );
    assert.ok(restored.sent.some(([, message]) => message.error?.code === 'SAVE_AMBIGUOUS'));
    assert.equal(restored.calls.length, 0);
});

test('a pending cancellation fingerprint survives repeated lock and settings changes', async () => {
    const { webcrypto } = require('node:crypto');
    const { fields } = require('./helpers/worker-harness.cjs');
    let holdFingerprint = false;
    let releaseFingerprint;
    let markStarted;
    const fingerprintStarted = new Promise(resolve => {
        markStarted = resolve;
    });
    const fingerprintGate = new Promise(resolve => {
        releaseFingerprint = resolve;
    });
    const subtle = new Proxy(webcrypto.subtle, {
        get(target, name) {
            if (name === 'digest') {
                return async (...args) => {
                    const input = new TextDecoder().decode(args[1]);
                    if (holdFingerprint && input.includes('synthetic code')) {
                        markStarted();
                        await fingerprintGate;
                    }
                    return target.digest(...args);
                };
            }
            const value = Reflect.get(target, name, target);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
    const f = workerFixture({
        globals: {
            crypto: {
                subtle,
                getRandomValues: webcrypto.getRandomValues.bind(webcrypto),
            },
        },
    });
    await configure(f);
    execution(f, 'before-repeated-invalidations');
    await settle(f);
    holdFingerprint = true;
    const locking = f.request({ type: 'LOCK_VAULT' });
    await fingerprintStarted;
    assert.equal((await locking).ok, true);
    assert.equal((await f.request({ type: 'LOCK_VAULT' })).ok, true);
    const summary = await f.request({ type: 'GET_SETTINGS' });
    const saved = await f.request({
        type: 'SAVE_SETTINGS',
        settings: { ...fields, token: '', committerName: 'Changed while hashing' },
        expectedVersion: summary.settings.recordGeneration,
    });
    assert.equal(saved.ok, true);
    await unlock(f);
    execution(f, 'new-after-repeated-invalidations');
    const matching = sync(f, 'late-old-after-repeated-invalidations');
    await flush();
    releaseFingerprint();
    await matching;
    await completed(f, 'late-old-after-repeated-invalidations');
    assert.equal(
        f.sent.some(([, message]) => message.type === 'CODE_DATA'),
        false,
    );
    assert.ok(f.sent.some(([, message]) => message.error?.code === 'SAVE_AMBIGUOUS'));
    assert.equal(f.calls.length, 0);
    await settle(f);
    assert.equal(JSON.stringify(f.persisted).includes('synthetic code'), false);
});
