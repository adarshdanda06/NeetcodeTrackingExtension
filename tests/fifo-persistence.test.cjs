const test = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { workerFixture, configure } = require('./helpers/worker-harness.cjs');

test('persistence cannot drop a cancelled capture before its safety digest is ready', async () => {
    let holdDigests = false;
    const pendingDigests = [];
    const subtle = {};
    for (const method of ['importKey', 'deriveKey', 'encrypt', 'decrypt']) {
        subtle[method] = (...args) => webcrypto.subtle[method](...args);
    }
    subtle.digest = (...args) => {
        if (!holdDigests) return webcrypto.subtle.digest(...args);
        return new Promise(resolve => {
            pendingDigests.push(() => resolve(webcrypto.subtle.digest(...args)));
        });
    };
    const f = workerFixture({
        globals: {
            crypto: { subtle, getRandomValues: bytes => webcrypto.getRandomValues(bytes) },
        },
    });
    await configure(f);
    const code = 'synthetic solution retained only until cancellation';
    f.chrome.webRequest.onBeforeRequest.fire({
        tabId: 7,
        frameId: 0,
        documentId: 'synthetic-persistence-document',
        method: 'POST',
        requestId: 'synthetic-execution',
        url: 'https://neetcode.io/api/executeCodeFunctionHttp',
        requestBody: {
            raw: [
                {
                    bytes: new TextEncoder().encode(
                        JSON.stringify({
                            data: { problemId: 'two-sum', rawCode: code, lang: 'python' },
                        }),
                    ).buffer,
                },
            ],
        },
    });
    await f.evaluate('pendingCodeByTab[7].pageUrl');
    for (let i = 0; i < 5; i++) {
        await new Promise(resolve => setImmediate(resolve));
        await f.evaluate('queuePersistence');
    }

    const originalGet = f.chrome.storage.local.get;
    let releaseRecord;
    let recordStarted;
    const recordReadStarted = new Promise(resolve => {
        recordStarted = resolve;
    });
    let interceptRecord = true;
    f.chrome.storage.local.get = async key => {
        if (interceptRecord) {
            interceptRecord = false;
            recordStarted();
            await new Promise(resolve => {
                releaseRecord = resolve;
            });
        }
        return originalGet(key);
    };
    const writes = [];
    const originalSet = f.chrome.storage.session.set;
    f.chrome.storage.session.set = async value => {
        if (value.saveReservationsV1) writes.push(structuredClone(value.saveReservationsV1));
        return originalSet(value);
    };

    const persistence = f.evaluate('persistSaveQueue()');
    await recordReadStarted;
    holdDigests = true;
    f.evaluate('cancelReservation(saveReservations[0], "SAVE_CANCELLED", false)');
    releaseRecord();
    try {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(pendingDigests.length, 1, 'Cancellation must create one safety digest');
        assert.equal(writes.length, 0, 'A queue snapshot must wait for cancellation history');
    } finally {
        holdDigests = false;
        for (const release of pendingDigests) release();
        await persistence;
        await f.evaluate('queuePersistence');
    }
    const saved = f.persisted.session.saveReservationsV1;
    assert.equal(saved.retired.length, 1);
    assert.equal(
        JSON.stringify(saved).includes(code),
        false,
        'Cancelled solution code is released',
    );
    await f.request({ type: 'LOCK_VAULT' });
});
