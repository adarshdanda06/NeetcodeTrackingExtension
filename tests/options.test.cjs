/*
 * NeetcodeTrackingExtension/ -> tests/ -> options.test.cjs
 * Purpose: exercise the real settings controller through a minimal DOM and worker.
 * Agent skills: browser form events and synthetic WebAuthn provider fixtures.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { webcrypto } = require('node:crypto');
const { loadScript, root } = require('./helpers/extension-harness.cjs');
const { workerFixture, configure, fields, origin } = require('./helpers/worker-harness.cjs');

async function optionsFixture({ worker = workerFixture(), credentials } = {}) {
    assert.ok(fs.existsSync(path.join(root, 'options.js')), 'Settings controller must exist');
    const nodes = new Map();
    function node(id) {
        if (!nodes.has(id)) {
            nodes.set(id, {
                value: '',
                textContent: '',
                hidden: false,
                disabled: false,
                required: false,
                listeners: {},
                addEventListener(name, fn) {
                    this.listeners[name] = fn;
                },
                reportValidity: () => true,
                focus() {},
            });
        }
        return nodes.get(id);
    }
    const events = {};
    const fakeCredential = async publicKey => {
        const bytes = new Uint8Array(32).fill(9);
        const client = new TextEncoder().encode(
            JSON.stringify({
                type: 'webauthn.get',
                origin,
                challenge: Buffer.from(publicKey.challenge).toString('base64url'),
                crossOrigin: false,
            }),
        );
        const auth = new Uint8Array(37);
        auth.set(
            new Uint8Array(
                await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(origin)),
            ),
        );
        auth[32] = 5;
        return {
            rawId: bytes.buffer,
            response: { clientDataJSON: client.buffer, authenticatorData: auth.buffer },
            getClientExtensionResults: () => ({
                prf: { results: { first: new Uint8Array(32).fill(7).buffer } },
            }),
        };
    };
    const providerCalls = [];
    const provider = credentials || {
        async create({ publicKey }) {
            providerCalls.push('create');
            return fakeCredential(publicKey);
        },
        async get({ publicKey }) {
            providerCalls.push('get');
            return fakeCredential(publicKey);
        },
    };
    const f = loadScript('options.js', {
        document: {
            getElementById: node,
            addEventListener(name, fn) {
                events[name] = fn;
            },
            visibilityState: 'visible',
        },
        window: {
            addEventListener(name, fn) {
                events[name] = fn;
            },
        },
        navigator: { credentials: provider },
        chrome: { runtime: { sendMessage: message => worker.request(message) } },
    });
    await f.evaluate('optionsReady');
    function fill() {
        for (const [id, value] of Object.entries({
            'github-username': fields.username,
            'github-repository': fields.repoName,
            'github-token': fields.token,
            'committer-name': fields.committerName,
            'committer-email': fields.committerEmail,
        })) {
            node(id).value = value;
        }
    }
    return { ...f, worker, node, fill, providerCalls };
}
test('first run shows empty fields and no persisted token', async () => {
    const f = await optionsFixture();
    assert.equal(f.node('github-token').value, '');
    assert.match(f.node('vault-status').textContent, /not configured/i);
});
test('Save enrolls, encrypts and locks with Unlock immediately enabled', async () => {
    const f = await optionsFixture();
    f.fill();
    await f.context.handleSave({ preventDefault() {} });
    assert.deepEqual(f.providerCalls, ['create', 'get']);
    assert.equal((await f.worker.request({ type: 'GET_SETTINGS' })).settings.isUnlocked, false);
    assert.equal(Object.keys(f.worker.persisted.session).length, 0);
    assert.equal(f.node('unlock-vault').disabled, false);
    assert.match(f.node('vault-status').textContent, /^Locked/);
    assert.equal(f.node('github-token').value, '');
    assert.equal(JSON.stringify(f.worker.persisted.local).includes(fields.token), false);
});
test('existing settings restore public fields and blank-token Save retains vault', async () => {
    const worker = workerFixture();
    await configure(worker);
    const original = worker.persisted.local.githubSettingsV2.vault.ciphertext;
    const f = await optionsFixture({ worker });
    assert.equal(f.node('github-username').value, fields.username);
    assert.equal(f.node('github-token').value, '');
    f.node('committer-name').value = 'Another name';
    await f.context.handleSave({ preventDefault() {} });
    assert.equal(worker.persisted.local.githubSettingsV2.vault.ciphertext, original);
    assert.equal(worker.persisted.local.githubSettingsV2.committerName, 'Another name');
    assert.equal(f.providerCalls.length, 0);
    assert.equal((await worker.request({ type: 'GET_SETTINGS' })).settings.isUnlocked, false);
    assert.equal(f.node('unlock-vault').disabled, false);
});
test('cancelled PIN prompt preserves encrypted data and shows safe feedback', async () => {
    const worker = workerFixture();
    await configure(worker);
    await worker.request({ type: 'LOCK_VAULT' });
    const f = await optionsFixture({
        worker,
        credentials: {
            async get() {
                throw Object.assign(new Error(fields.token), { name: 'NotAllowedError' });
            },
        },
    });
    await f.context.handleUnlock();
    assert.equal((await worker.request({ type: 'GET_SETTINGS' })).settings.isUnlocked, false);
    assert.match(f.node('settings-status').textContent, /cancel|timed out/i);
    assert.equal(f.node('settings-status').textContent.includes(fields.token), false);
});
test('missing PRF fails enrollment without plaintext fallback', async () => {
    const f = await optionsFixture({
        credentials: {
            async create() {
                return { rawId: new Uint8Array(32).buffer, getClientExtensionResults: () => ({}) };
            },
            async get() {
                return { rawId: new Uint8Array(32).buffer, getClientExtensionResults: () => ({}) };
            },
        },
    });
    f.fill();
    await f.context.handleSave({ preventDefault() {} });
    assert.equal(Object.keys(f.worker.persisted.local).length, 0);
    assert.match(f.node('settings-status').textContent, /PRF|supported/i);
});
test('Lock and confirmed Clear update state and remove appropriate secrets', async () => {
    const worker = workerFixture();
    await configure(worker);
    const f = await optionsFixture({ worker });
    await f.context.handleLock();
    assert.match(f.node('vault-status').textContent, /locked/i);
    assert.equal(Object.keys(worker.persisted.session).length, 0);
    await f.context.handleClear();
    assert.equal(Object.keys(worker.persisted.local).length, 0);
    assert.equal(f.node('github-username').value, '');
    assert.equal(f.node('github-token').value, '');
});
test('Test connection does not save an unsaved token', async () => {
    const f = await optionsFixture();
    f.fill();
    await f.context.handleTest();
    assert.equal(Object.keys(f.worker.persisted.local).length, 0);
    assert.equal(f.worker.calls.length, 2);
    assert.match(f.node('settings-status').textContent, /Write permission is not verified/);
});

for (const existing of [false, true]) {
    test(`Test connection preserves a ${existing ? 'replacement' : 'new'} token for Save`, async () => {
        const worker = workerFixture();
        if (existing) await configure(worker);
        const f = await optionsFixture({ worker });
        f.fill();
        const candidate = 'synthetic-replacement-token';
        f.node('github-token').value = candidate;
        await f.context.handleTest();
        assert.equal(f.node('github-token').value, candidate);
        await f.context.handleSave({ preventDefault() {} });
        assert.equal(f.node('github-token').value, '');
        await f.context.handleUnlock();
        assert.equal(worker.persisted.session.githubVaultSessionV1.token, candidate);
        assert.equal(JSON.stringify(worker.persisted.local).includes(candidate), false);
    });
}
for (const action of ['handleClear', 'handleLock']) {
    test(`late passkey creation after ${action} cannot start another prompt or save`, async () => {
        let finishCreate;
        let notify;
        let gets = 0;
        const started = new Promise(resolve => {
            notify = resolve;
        });
        const f = await optionsFixture({
            credentials: {
                async create() {
                    notify();
                    return new Promise(resolve => {
                        finishCreate = resolve;
                    });
                },
                async get() {
                    gets++;
                    throw new Error('Unexpected follow-up prompt');
                },
            },
        });
        f.fill();
        const saving = f.context.handleSave({ preventDefault() {} });
        await started;
        await f.context[action]();
        const status = f.node('settings-status').textContent;
        finishCreate({
            rawId: new Uint8Array(32).buffer,
            getClientExtensionResults: () => ({
                prf: { results: { first: new Uint8Array(32).fill(7).buffer } },
            }),
        });
        await saving;
        assert.equal(gets, 0);
        assert.equal(Object.keys(f.worker.persisted.local).length, 0);
        assert.equal(Object.keys(f.worker.persisted.session).length, 0);
        assert.equal(f.node('settings-status').textContent, status);
    });
}
test('existing vault unlock and token replacement use the selected verified credential', async () => {
    const worker = workerFixture();
    await configure(worker);
    await worker.request({ type: 'LOCK_VAULT' });
    const f = await optionsFixture({ worker });
    await f.context.handleUnlock();
    assert.equal((await worker.request({ type: 'GET_SETTINGS' })).settings.isUnlocked, true);
    assert.deepEqual(f.providerCalls, ['get']);
    f.node('github-token').value = 'replacement-synthetic-token';
    await f.context.handleSave({ preventDefault() {} });
    assert.equal(Object.keys(worker.persisted.session).length, 0);
    assert.equal(f.node('unlock-vault').disabled, false);
    await f.context.handleUnlock();
    assert.equal(
        worker.persisted.session.githubVaultSessionV1.token,
        'replacement-synthetic-token',
    );
    assert.equal(
        JSON.stringify(worker.persisted.local).includes('replacement-synthetic-token'),
        false,
    );
    assert.deepEqual(f.providerCalls, ['get', 'get', 'get']);
});
test('corrupt encrypted token stays locked and shows safe recovery guidance', async () => {
    const worker = workerFixture();
    await configure(worker);
    await worker.request({ type: 'LOCK_VAULT' });
    const vault = worker.persisted.local.githubSettingsV2.vault;
    const raw = Buffer.from(vault.ciphertext, 'base64url');
    raw[0] ^= 1;
    vault.ciphertext = raw.toString('base64url');
    const original = vault.ciphertext;
    const f = await optionsFixture({ worker });
    await f.context.handleUnlock();
    assert.equal((await worker.request({ type: 'GET_SETTINGS' })).settings.isUnlocked, false);
    assert.equal(worker.persisted.local.githubSettingsV2.vault.ciphertext, original);
    assert.match(f.node('settings-status').textContent, /original passkey|clear settings/i);
});
test('focus refresh updates pristine repository fields changed by another tab', async () => {
    const worker = workerFixture();
    await configure(worker);
    const f = await optionsFixture({ worker });
    const expectedVersion = worker.persisted.local.githubSettingsV2.recordGeneration;
    await worker.request({
        type: 'SAVE_SETTINGS',
        settings: { ...fields, token: '', repoName: 'another-repo' },
        expectedVersion,
    });
    await f.context.loadSettings(false);
    assert.equal(f.node('github-repository').value, 'another-repo');
});
test('changed vault invalidates dirty fields and discards any unsaved token until refresh', async () => {
    const worker = workerFixture();
    await configure(worker);
    const f = await optionsFixture({ worker });
    f.node('github-repository').value = 'unsaved-repo';
    f.node('github-token').value = 'unsaved-synthetic-token';
    const expectedVersion = worker.persisted.local.githubSettingsV2.recordGeneration;
    await worker.request({
        type: 'SAVE_SETTINGS',
        settings: { ...fields, token: '', repoName: 'another-repo' },
        expectedVersion,
    });
    await f.context.loadSettings(false);
    assert.equal(f.node('github-token').value, '');
    assert.equal(f.node('save-settings').disabled, true);
    assert.match(f.node('settings-status').textContent, /another tab|reload settings/i);
    await f.context.handleSave({ preventDefault() {} });
    assert.equal(worker.persisted.local.githubSettingsV2.repoName, 'another-repo');
    await f.context.loadSettings(true);
    assert.equal(f.node('github-repository').value, 'another-repo');
    assert.equal(f.node('save-settings').disabled, false);
});

for (const action of ['handleUnlock', 'handleLock']) {
    test(`${action} cannot pair stale edited fields with another tab's settings version`, async () => {
        const worker = workerFixture();
        await configure(worker, false);
        const f = await optionsFixture({ worker });
        f.node('committer-name').value = 'Pending local name';
        const expectedVersion = worker.persisted.local.githubSettingsV2.recordGeneration;
        await worker.request({
            type: 'SAVE_SETTINGS',
            settings: { ...fields, token: '', repoName: 'new-repository' },
            expectedVersion,
        });
        const refreshing = f.context.loadSettings(false);
        await f.context[action]();
        await refreshing;
        assert.equal(f.node('save-settings').disabled, true);
        assert.match(f.node('settings-status').textContent, /another tab|reload settings/i);
        await f.context.handleSave({ preventDefault() {} });
        assert.equal(worker.persisted.local.githubSettingsV2.repoName, 'new-repository');
        await f.context.loadSettings(true);
        assert.equal(f.node('github-repository').value, 'new-repository');
        assert.equal(f.node('save-settings').disabled, false);
    });

    test(`${action} refreshes pristine public fields before adopting a newer settings version`, async () => {
        const worker = workerFixture();
        await configure(worker, false);
        const f = await optionsFixture({ worker });
        await worker.request({
            type: 'SAVE_SETTINGS',
            settings: { ...fields, token: '', repoName: 'new-repository' },
            expectedVersion: worker.persisted.local.githubSettingsV2.recordGeneration,
        });
        await f.context[action]();
        assert.equal(f.node('github-repository').value, 'new-repository');
        f.node('committer-name').value = 'Updated name';
        await f.context.handleSave({ preventDefault() {} });
        assert.equal(worker.persisted.local.githubSettingsV2.repoName, 'new-repository');
        assert.equal(worker.persisted.local.githubSettingsV2.committerName, 'Updated name');
    });
}

test('native credential exceptions never display raw messages during enrollment or unlock', async () => {
    for (const name of ['InvalidStateError', 'NotSupportedError']) {
        for (const operation of ['enroll', 'unlock']) {
            const worker = workerFixture();
            if (operation === 'unlock') {
                await configure(worker);
                await worker.request({ type: 'LOCK_VAULT' });
            }
            const native = new DOMException(`Synthetic native detail ${fields.token}`, name);
            const fail = async () => {
                throw native;
            };
            const f = await optionsFixture({ worker, credentials: { create: fail, get: fail } });
            if (operation === 'enroll') {
                f.fill();
                await f.context.handleSave({ preventDefault() {} });
            } else {
                await f.context.handleUnlock();
            }
            assert.equal(
                f.node('settings-status').textContent,
                'Could not complete this action. Your existing encrypted vault was preserved.',
            );
            assert.equal(
                (await worker.request({ type: 'GET_SETTINGS' })).settings?.isUnlocked ?? false,
                false,
            );
        }
    }
});

test('a local exception cannot impersonate a fixed worker error by using its code', async () => {
    const f = await optionsFixture();
    const forged = Object.assign(new Error('Synthetic private detail'), {
        code: 'STORAGE_UNAVAILABLE',
    });
    assert.equal(
        f.context.uiError(forged),
        'Could not complete this action. Your existing encrypted vault was preserved.',
    );
});

test('actual worker errors and transport failures retain their fixed user messages', async () => {
    const message = 'Settings storage is unavailable. Reload the extension and try again.';
    const f = await optionsFixture({
        worker: {
            request: async () => ({ ok: false, error: { code: 'STORAGE_UNAVAILABLE', message } }),
        },
    });
    assert.equal(f.node('settings-status').textContent, message);
    for (const response of [
        null,
        { ok: false, error: { code: 11, message: 'Synthetic private detail' } },
    ]) {
        const malformed = await optionsFixture({ worker: { request: async () => response } });
        assert.equal(
            malformed.node('settings-status').textContent,
            'The extension could not complete this action.',
        );
    }
    const disconnected = await optionsFixture({
        worker: {
            request: async () => {
                throw new DOMException('Synthetic private browser detail', 'InvalidStateError');
            },
        },
    });
    assert.equal(
        disconnected.node('settings-status').textContent,
        'Could not reach the extension. Reload it and reopen settings.',
    );
});
