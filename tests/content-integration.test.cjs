/*
 * NeetcodeTrackingExtension/ -> tests/ -> content-integration.test.cjs
 * Purpose: verify extraction sends credential-free data and renders safe results.
 * Agent skills: DOM fixtures and Chrome runtime messaging.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { contentFixture } = require('./helpers/extension-harness.cjs');
const { event } = require('./helpers/extension-harness.cjs');

function fixture(response) {
    class FixedDate extends Date {
        constructor() {
            super('2026-11-23T02:00:00Z');
        }
    }
    const messages = [];
    const f = contentFixture({
        config: undefined,
        Date: FixedDate,
        fetch: () => {
            assert.fail('Content script must not call GitHub');
        },
        chrome: {
            runtime: {
                id: 'extension',
                onMessage: event(),
                async sendMessage(message) {
                    messages.push(message);
                    return response;
                },
            },
        },
        document: {
            body: { innerText: 'Arrays' },
            querySelectorAll: selector =>
                selector === 'h1'
                    ? [{ textContent: 'Two Sum', closest: () => null, getClientRects: () => [{}] }]
                    : [],
            querySelector: selector =>
                ({
                    h1: { textContent: 'Two Sum' },
                    'main.my-article-component-container': {
                        childNodes: [],
                        querySelector: () => null,
                    },
                    '.selected-language': { textContent: 'Python' },
                    '.company-tags-container': {
                        querySelectorAll: () => [
                            { textContent: ' Arrays ' },
                            { textContent: 'Two Pointers' },
                        ],
                    },
                })[selector],
        },
    });
    f.evaluate(
        'globalThis.toasts = []; showToast = (message, color, duration, action) => toasts.push({ message, action });',
    );
    return { ...f, messages };
}

test('automatic saves retain the submitted language when the current selector changes', async () => {
    const f = fixture({ ok: true });
    const original = f.context.document.querySelector;
    f.context.document.querySelector = selector =>
        selector === '.selected-language' ? { textContent: 'JavaScript' } : original(selector);
    await f.context.processAndUpload(
        'def solve():\n    return 42',
        'auto',
        'ticket',
        null,
        'Python',
    );
    assert.equal(f.messages[0].payload.files[0].extension, 'py');
});

test('manual saves use the language captured with the editor model rather than a later selector', async () => {
    const f = fixture({ ok: true });
    f.context.chrome.runtime.sendMessage = async message => {
        f.messages.push(message);
        return message.type === 'GET_EDITOR_CODE'
            ? { ok: true, code: 'def solve():\n    return 42', language: 'python' }
            : { ok: true };
    };
    const original = f.context.document.querySelector;
    f.context.document.querySelector = selector =>
        selector === '.selected-language' ? { textContent: 'JavaScript' } : original(selector);
    await f.context.saveManual({ pageUrl: f.context.location.href, uploadTicket: 'ticket' });
    assert.equal(
        f.messages.find(message => message.type === 'UPLOAD_PROBLEM').payload.files[0].extension,
        'py',
    );
});

test('a missing submitted language never falls back to the current language selector', async () => {
    const f = fixture({ ok: true });
    await f.context.processAndUpload('def solve(): pass', 'auto', 'ticket', null, null);
    assert.deepEqual(
        f.messages.map(message => message.type),
        ['CANCEL_SAVE'],
    );
    assert.match(f.context.toasts.at(-1).message, /submitted language.*Click the extension/);
});

test('diagram references survive extraction into the uploaded problem Markdown', async () => {
    const f = fixture({ ok: true });
    const original = f.context.document.querySelector;
    const image = {
        nodeType: 1,
        tagName: 'IMG',
        textContent: '',
        childNodes: [],
        getAttribute: name => ({ src: '/images/tree.png', alt: 'Tree diagram' })[name],
    };
    f.context.document.querySelector = selector =>
        selector === 'main.my-article-component-container'
            ? { childNodes: [image], querySelector: () => null }
            : original(selector);
    await f.context.processAndUpload('code', 'manual');
    const markdown = f.messages[0].payload.files.find(file => file.kind === 'problem').content;
    assert.ok(markdown.includes('![Tree diagram](<https://neetcode.io/images/tree.png>)'));
});
test('uploads optional solution and exact enriched problem data in one credential-free message', async () => {
    const f = fixture({ ok: true, updated: false });
    await f.context.processAndUpload('café', 'manual', 'synthetic-upload-ticket');
    assert.equal(f.messages.length, 1);
    const message = f.messages[0];
    assert.equal(message.type, 'UPLOAD_PROBLEM');
    assert.equal(message.uploadTicket, 'synthetic-upload-ticket');
    assert.equal(message.payload.title, 'two-sum');
    assert.equal(message.payload.date, '2026-11-23');
    assert.deepEqual(
        Array.from(message.payload.files, x => [x.kind, x.extension]),
        [
            ['solution', 'py'],
            ['problem', 'md'],
        ],
    );
    assert.equal(
        message.payload.files[1].content,
        '---\ntags:\n - Arrays\n - Two-Pointers\n\ncreated: 2026-11-23\n\n---\n\n## Notes\n\n<!-- Add your thoughts, edge cases, mistakes -->\n\n---\n\n# **Two Sum**\n',
    );
    assert.equal('token' in message.payload, false);
    assert.equal(f.context.toasts[0].message, 'Saved via click');
});
test('blocked trigger shows settings action without starting DOM extraction', () => {
    const f = fixture({ ok: true });
    f.context.chrome.runtime.onMessage.fire(
        { type: 'SAVE_BLOCKED', error: { code: 'VAULT_LOCKED', message: 'Unlock before saving.' } },
        { id: 'extension' },
    );
    assert.equal(f.context.toasts[0].message, 'Unlock before saving.');
    assert.equal(f.messages.length, 0);
});
test('blank code saves only problem and shows one final notification', async () => {
    const f = fixture({ ok: true });
    await f.context.processAndUpload('', 'manual');
    assert.deepEqual(
        Array.from(f.messages[0].payload.files, x => x.kind),
        ['problem'],
    );
    assert.equal(f.context.toasts.length, 1);
    assert.equal(f.context.toasts[0].message, 'Saved problem only via click');
});
test('locked upload offers settings action and does not report success or replay', async () => {
    const f = fixture({
        ok: false,
        error: { code: 'VAULT_LOCKED', message: 'Unlock in settings.' },
    });
    await f.context.processAndUpload('code', 'auto');
    assert.equal(f.context.toasts[0].message, 'Unlock in settings.');
    assert.equal(typeof f.context.toasts[0].action, 'function');
    await f.context.toasts[0].action();
    assert.deepEqual(
        f.messages.map(x => x.type),
        ['UPLOAD_PROBLEM', 'OPEN_SETTINGS'],
    );
});
test('manual trigger acknowledges acceptance immediately instead of leaving sender unanswered', async () => {
    const f = fixture({ ok: true });
    f.evaluate(
        'globalThis.jobs = []; getCode = () => ({ code: "synthetic code", language: "python" }); processAndUpload = async (...args) => { jobs.push(args); };',
    );
    let acknowledgement;
    f.context.location = { href: 'https://neetcode.io/problems/two-sum' };
    f.context.chrome.runtime.onMessage.fire(
        {
            type: 'MANUAL_TRIGGER',
            pageUrl: f.context.location.href,
            uploadTicket: 'synthetic-ticket',
        },
        { id: 'extension' },
        value => {
            acknowledgement = value;
        },
    );
    assert.equal(acknowledgement?.accepted, true);
    await Promise.resolve();
    assert.deepEqual(Array.from(f.context.jobs[0]), [
        'synthetic code',
        'manual',
        'synthetic-ticket',
        f.context.location.href,
        'python',
    ]);
});

test('manual trigger refuses a different problem before reading editor contents', () => {
    const f = fixture({ ok: true });
    f.context.location = { href: 'https://neetcode.io/problems/spiral-matrix' };
    f.evaluate('getCode = () => { throw new Error("Must not read editor"); };');
    let result;
    f.context.chrome.runtime.onMessage.fire(
        { type: 'MANUAL_TRIGGER', pageUrl: 'https://neetcode.io/problems/two-sum' },
        { id: 'extension' },
        value => {
            result = value;
        },
    );
    assert.equal(result?.accepted, false);
    assert.equal(result?.reason, 'PAGE_CHANGED');
    assert.equal(f.messages.length, 0);
});

test('navigation during extraction cancels the reservation without sending an upload', async () => {
    const f = fixture({ ok: true });
    const pageUrl = 'https://neetcode.io/problems/two-sum';
    f.context.location = { href: pageUrl };
    f.evaluate(
        'buildUploadPayload = async () => { location.href = "https://neetcode.io/problems/spiral-matrix"; return {}; };',
    );
    const result = await f.context.addContentToGitHub(
        'code',
        'two-sum',
        'text',
        'Python',
        'ticket',
        pageUrl,
    );
    assert.equal(result.error.code, 'PAGE_CHANGED');
    assert.deepEqual(
        f.messages.map(message => message.type),
        ['CANCEL_SAVE'],
    );
});

test('automatic trigger refuses captured code belonging to a different problem', () => {
    const f = fixture({ ok: true });
    f.context.location = { href: 'https://neetcode.io/problems/spiral-matrix/question' };
    f.evaluate('globalThis.jobs = []; processAndUpload = async (...args) => { jobs.push(args); };');
    let result;
    f.context.chrome.runtime.onMessage.fire(
        {
            type: 'CODE_DATA',
            pageUrl: 'https://neetcode.io/problems/two-sum',
            code: 'first problem code',
            title: 'two-sum',
            uploadTicket: 'ticket',
        },
        { id: 'extension' },
        value => {
            result = value;
        },
    );
    assert.equal(result?.accepted, false);
    assert.equal(f.context.jobs.length, 0);
});

test('automatic trigger accepts the captured route independently of backend problem ID', () => {
    const f = fixture({ ok: true });
    const pageUrl = 'https://neetcode.io/problems/two-integer-sum/question';
    f.context.location = { href: pageUrl };
    f.evaluate('globalThis.jobs = []; processAndUpload = async (...args) => { jobs.push(args); };');
    let result;
    f.context.chrome.runtime.onMessage.fire(
        {
            type: 'CODE_DATA',
            pageUrl,
            title: 'backend-id-123',
            code: 'solution',
            language: 'Python',
            uploadTicket: 'ticket',
        },
        { id: 'extension' },
        value => {
            result = value;
        },
    );
    assert.equal(result?.accepted, true);
    assert.deepEqual(Array.from(f.context.jobs[0]), [
        'solution',
        'auto',
        'ticket',
        pageUrl,
        'Python',
    ]);
});

test('problem without optional topic markup still uploads successfully', async () => {
    const f = fixture({ ok: true });
    const original = f.context.document.querySelector;
    f.context.document.querySelector = selector =>
        selector === '.company-tags-container' ? null : original(selector);
    await f.context.processAndUpload('code', 'manual');
    assert.equal(f.messages[0].type, 'UPLOAD_PROBLEM');
    assert.match(f.context.toasts.at(-1).message, /Saved via click/);
});

test('missing required problem markup finishes with feedback and no upload', async () => {
    const f = fixture({ ok: true });
    let cancel;
    let disconnected = false;
    f.context.setTimeout = fn => {
        cancel ||= fn;
        return 1;
    };
    f.context.clearTimeout = () => {};
    f.context.MutationObserver = class {
        observe() {}
        disconnect() {
            disconnected = true;
        }
    };
    f.context.document.querySelector = () => null;
    const job = f.context.processAndUpload('code', 'manual');
    cancel();
    await job;
    assert.equal(f.messages.length, 0);
    assert.equal(disconnected, true);
    assert.match(f.context.toasts.at(-1).message, /Problem details did not load/);
});
test('foreign senders cannot start or acknowledge a save trigger', () => {
    const f = fixture({ ok: true });
    f.evaluate('globalThis.jobs = []; processAndUpload = async (...args) => { jobs.push(args); };');
    let acknowledgement;
    f.context.chrome.runtime.onMessage.fire(
        { type: 'CODE_DATA', code: 'code', title: 'x' },
        { id: 'foreign' },
        value => {
            acknowledgement = value;
        },
    );
    assert.equal(acknowledgement, undefined);
    assert.equal(f.context.jobs.length, 0);
});

test('readiness probe is side-effect free and reinjection registers only one receiver', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { root } = require('./helpers/extension-harness.cjs');
    const f = fixture({ ok: true });
    f.evaluate(fs.readFileSync(path.join(root, 'content-script.js'), 'utf8'));
    assert.equal(f.context.chrome.runtime.onMessage.listeners.length, 1);
    let result;
    f.context.chrome.runtime.onMessage.fire({ type: 'PAGE_READY' }, { id: 'extension' }, value => {
        result = value;
    });
    assert.equal(result?.ready, true);
    assert.equal(f.messages.length, 0);
    assert.equal(f.context.toasts.length, 0);
});

test('unsupported language stops saves instead of mislabeling the solution as Python', async () => {
    const f = fixture({ ok: true });
    const original = f.context.document.querySelector;
    f.context.document.querySelector = selector =>
        selector === '.selected-language'
            ? { textContent: 'Unknown language' }
            : original(selector);
    await f.context.processAndUpload('synthetic code', 'manual');
    assert.equal(f.messages.length, 0);
    assert.equal(
        f.context.toasts.at(-1).message,
        'This language is not supported. No files were saved.',
    );
});

test('failed complete-model capture stops manual saves without uploading partial DOM code', async () => {
    const f = fixture({ ok: false, error: { code: 'EDITOR_UNAVAILABLE' } });
    await f.context.saveManual({
        pageUrl: f.context.location.href,
        uploadTicket: 'synthetic-ticket',
    });
    assert.deepEqual(
        f.messages.map(message => message.type),
        ['GET_EDITOR_CODE', 'CANCEL_SAVE'],
    );
    assert.match(f.context.toasts.at(-1).message, /Could not read the complete editor code/);
});

test('manual editor failures show a fixed diagnostic code at the start of the toast', async () => {
    for (const code of [
        'EDITOR_API_UNAVAILABLE',
        'EDITOR_AMBIGUOUS',
        'EDITOR_READ_TIMEOUT',
        'EDITOR_INJECTION_FAILED',
        'PAGE_CHANGED',
    ]) {
        const f = fixture({ ok: false, error: { code, message: 'private worker details' } });
        await f.context.saveManual({ pageUrl: f.context.location.href });
        assert.ok(f.context.toasts.at(-1).message.startsWith(`[${code}] `));
        assert.doesNotMatch(f.context.toasts.at(-1).message, /private worker details/);
        assert.equal(
            f.messages.some(message => message.type === 'UPLOAD_PROBLEM'),
            false,
        );
    }
});

test('messaging failures and malformed editor responses have distinct safe codes', async () => {
    const unavailable = fixture({ ok: true });
    unavailable.context.chrome.runtime.sendMessage = async () => {
        throw new Error('private browser details');
    };
    await unavailable.context.saveManual({ pageUrl: unavailable.context.location.href });
    assert.match(unavailable.context.toasts.at(-1).message, /^\[EDITOR_MESSAGE_FAILED\]/);
    for (const response of [
        { ok: true },
        { ok: false, error: { code: 'private-code', message: 'private details' } },
    ]) {
        const f = fixture(response);
        await f.context.saveManual({ pageUrl: f.context.location.href });
        assert.match(f.context.toasts.at(-1).message, /^\[EDITOR_RESPONSE_INVALID\]/);
        assert.doesNotMatch(f.context.toasts.at(-1).message, /private/);
    }
});

test('navigation while awaiting the editor prevents a manual upload', async () => {
    const f = fixture({ ok: true });
    f.context.chrome.runtime.sendMessage = async () => {
        f.context.location.href += '-other';
        return { ok: true, code: 'synthetic code' };
    };
    await f.context.saveManual({ pageUrl: f.context.location.href });
    assert.equal(f.messages.length, 0);
    assert.match(f.context.toasts.at(-1).message, /No files were saved/);
});

test('manual save sends complete model code unchanged through to the upload', async () => {
    const f = fixture({ ok: true });
    const code = 'def solve():\n    return "café"\n' + '# more code\n'.repeat(1000);
    f.context.chrome.runtime.sendMessage = async message => {
        f.messages.push(message);
        return message.type === 'GET_EDITOR_CODE'
            ? { ok: true, code, language: 'python' }
            : { ok: true };
    };
    await f.context.saveManual({
        pageUrl: f.context.location.href,
        uploadTicket: 'synthetic-ticket',
    });
    assert.deepEqual(
        f.messages.map(message => message.type),
        ['GET_EDITOR_CODE', 'UPLOAD_PROBLEM'],
    );
    assert.equal(f.messages[1].payload.files[0].content, code);
    assert.equal(f.messages[1].uploadTicket, 'synthetic-ticket');
});

test('manual and automatic no-op saves report that the problem is already saved', async () => {
    for (const source of ['manual', 'auto']) {
        for (const code of ['', 'unchanged synthetic code']) {
            const f = fixture({ ok: true, updated: false, unchanged: true });
            await f.context.processAndUpload(code, source);
            assert.equal(f.context.toasts.at(-1).message, 'Already saved, nothing to update.');
        }
    }
});

test('stale automatic saves show a fixed toast, including query-only route changes', () => {
    const f = fixture({ ok: true });
    const pageUrl = 'https://neetcode.io/problems/two-sum?tab=question';
    f.context.location.href = 'https://neetcode.io/problems/two-sum?tab=results';
    let acknowledgement;
    f.context.chrome.runtime.onMessage.fire(
        { type: 'CODE_DATA', pageUrl, title: 'two-sum', code: 'synthetic code' },
        { id: 'extension' },
        value => {
            acknowledgement = value;
        },
    );
    assert.equal(acknowledgement.reason, 'PAGE_CHANGED');
    assert.equal(f.messages.length, 0);
    assert.equal(
        f.context.toasts.at(-1).message,
        'The page changed before the automatic save arrived. Click the extension again to save this problem.',
    );
});

test('an in-article title appears once in the generated problem Markdown', async () => {
    const f = fixture({ ok: true });
    const text = textContent => ({ nodeType: 3, textContent });
    const element = (tagName, childNodes) => ({
        nodeType: 1,
        tagName,
        childNodes,
        textContent: childNodes.map(child => child.textContent).join(''),
        classList: { contains: () => false },
    });
    const title = element('H1', [text('Two Sum')]);
    const article = element('MAIN', [
        element('DIV', [title]),
        element('P', [text('Find a pair.')]),
        element('H1', [text('Examples')]),
    ]);
    article.querySelector = selector => (selector === 'h1' ? title : null);
    const original = f.context.document.querySelector;
    f.context.document.querySelector = selector =>
        selector === 'main.my-article-component-container' ? article : original(selector);
    await f.context.processAndUpload('synthetic code', 'manual');
    const markdown = f.messages[0].payload.files.find(file => file.kind === 'problem').content;
    assert.equal((markdown.match(/Two Sum/g) || []).length, 1);
    assert.match(markdown, /# \*\*Two Sum\*\*\n\nFind a pair\.\n\n# Examples/);
});

test('a replacement runtime with the same extension ID installs one new receiver', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { root } = require('./helpers/extension-harness.cjs');
    const source = fs.readFileSync(path.join(root, 'content-script.js'), 'utf8');
    for (const invalidated of [false, true]) {
        const f = fixture({ ok: true });
        const oldRuntime = f.context.chrome.runtime;
        if (invalidated) {
            oldRuntime.onMessage.removeListener = () => {
                throw new Error('Invalidated');
            };
        }
        const runtime = { ...oldRuntime, onMessage: event() };
        f.context.chrome.runtime = runtime;
        f.evaluate(source);
        f.evaluate(source);
        assert.equal(runtime.onMessage.listeners.length, 1);
        if (!invalidated) assert.equal(oldRuntime.onMessage.listeners.length, 0);
        let ready;
        runtime.onMessage.fire({ type: 'PAGE_READY' }, { id: runtime.id }, value => {
            ready = value;
        });
        assert.equal(ready.ready, true);
    }
});

test('manual route and storage failures use the worker fixed messages instead of editor advice', async () => {
    const { workerFixture } = require('./helpers/worker-harness.cjs');
    const worker = workerFixture();
    for (const code of [
        'PAGE_CHANGED',
        'SETTINGS_CHANGED',
        'STORAGE_UNAVAILABLE',
        'UNAUTHORIZED',
    ]) {
        const f = fixture({ ok: false, error: { code, message: 'private untrusted details' } });
        await f.context.saveManual({ pageUrl: f.context.location.href });
        assert.equal(
            f.context.toasts[0].message,
            `[${code}] ${worker.evaluate(`ERROR_MESSAGES.${code}`)}`,
        );
        assert.equal(f.context.toasts.length, 1);
        assert.equal(
            f.messages.some(message => message.type === 'UPLOAD_PROBLEM'),
            false,
        );
    }
});

test('automatic blocked-save notifications offer settings only for configuration or unlock failures', () => {
    for (const code of [
        'VAULT_LOCKED',
        'NOT_CONFIGURED',
        'PAGE_CHANGED',
        'NETWORK_ERROR',
        'STORAGE_UNAVAILABLE',
    ]) {
        const f = fixture({ ok: true });
        f.context.chrome.runtime.onMessage.fire(
            { type: 'SAVE_BLOCKED', error: { code, message: 'Fixed test message' } },
            { id: 'extension' },
        );
        const actionable = ['VAULT_LOCKED', 'NOT_CONFIGURED'].includes(code);
        assert.equal(typeof f.context.toasts[0].action === 'function', actionable);
    }
});

test('empty-editor success, no-op and failure each produce one result toast', async () => {
    for (const source of ['manual', 'auto']) {
        for (const response of [
            { ok: true },
            { ok: true, unchanged: true },
            {
                ok: false,
                error: {
                    code: 'NETWORK_ERROR',
                    message: 'Could not connect to GitHub. Check your connection.',
                },
            },
        ]) {
            const f = fixture(response);
            await f.context.processAndUpload('   ', source);
            assert.equal(f.context.toasts.length, 1);
            if (response.unchanged) {
                assert.equal(f.context.toasts[0].message, 'Already saved, nothing to update.');
            } else if (!response.ok) {
                assert.equal(f.context.toasts[0].message, response.error.message);
            } else {
                assert.match(
                    f.context.toasts[0].message,
                    source === 'manual' ? /Saved problem only/ : /Problem description saved/,
                );
            }
        }
    }
});
