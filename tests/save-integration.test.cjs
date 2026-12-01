/*
 * Exercise real content/worker message handlers together; mock only browser, page and GitHub boundaries.
 * All credentials, editor contents and repository data are synthetic.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { contentFixture, event } = require('./helpers/extension-harness.cjs');
const { workerFixture, configure, problemSender } = require('./helpers/worker-harness.cjs');
const { gitRepository } = require('./helpers/git-repository.cjs');

const sender = { ...problemSender, documentId: 'integrated-problem-document' };
const folder = 'Data Structures & Algorithms/two-sum';
const solutionPath = `${folder}/solution.py`;
const problemPath = `${folder}/problem.md`;
const flush = () => new Promise(resolve => setImmediate(resolve));

async function waitFor(predicate, message) {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
        assert.ok(Date.now() < deadline, message);
        await flush();
    }
}

async function fixture(t, existing = {}) {
    const repository = gitRepository({ existing });
    const publications = [];
    const worker = workerFixture({
        fetch: async (url, init) => {
            const result = await repository.fetch(url, init);
            if (init.method === 'PATCH') publications.push({ ...repository.files });
            return result;
        },
    });
    await configure(worker);
    t.after(() => worker.request({ type: 'LOCK_VAULT' }));
    let editor = { code: 'def solve():\n    return "café"\n', language: 'python' };
    worker.chrome.scripting = {
        async executeScript(spec) {
            assert.equal(spec.world, 'MAIN');
            assert.equal(spec.target.tabId, sender.tab.id);
            assert.deepEqual(Array.from(spec.args), [sender.url]);
            return [{ result: { ...editor }, documentId: sender.documentId, frameId: 0 }];
        },
    };
    const requests = [];
    const heading = {
        textContent: 'Two Sum',
        closest: () => null,
        getClientRects: () => [{}],
    };
    const content = contentFixture({
        config: undefined,
        fetch: () => assert.fail('Content scripts cannot make authenticated requests'),
        chrome: {
            runtime: {
                id: worker.chrome.runtime.id,
                onMessage: event(),
                sendMessage(message) {
                    requests.push(message);
                    return worker.request(message, sender);
                },
            },
        },
        document: {
            body: { innerText: 'Arrays' },
            querySelectorAll: selector => (selector === 'h1' ? [heading] : []),
            querySelector: selector =>
                ({
                    'main.my-article-component-container': {
                        childNodes: [{ nodeType: 3, textContent: 'Find the matching pair.' }],
                        querySelector: () => null,
                    },
                    // Deliberately differs from the model/submission language.
                    '.selected-language': { textContent: 'JavaScript' },
                })[selector] || null,
        },
    });
    content.evaluate('globalThis.toasts = []; showToast = message => toasts.push(message);');
    worker.chrome.tabs.sendMessage = async (tabId, message, target) => {
        assert.equal(tabId, sender.tab.id);
        assert.equal(target.frameId, 0);
        if (target.documentId) assert.equal(target.documentId, sender.documentId);
        let response;
        content.context.chrome.runtime.onMessage.fire(
            message,
            { id: worker.chrome.runtime.id },
            value => {
                response = value;
            },
        );
        assert.ok(response, 'The actual content listener must acknowledge delivery');
        return response;
    };
    const click = () => worker.chrome.action.onClicked.fire({ id: sender.tab.id, url: sender.url });
    return {
        worker,
        content,
        repository,
        publications,
        requests,
        click,
        setEditor(code, language = 'python') {
            editor = { code, language };
        },
        toasts: content.context.toasts,
    };
}

test('toolbar saves connect real handlers for create, update and no-op while preserving notes', async t => {
    const f = await fixture(t);
    const initial = 'def solve():\n    return "café"\n';
    await f.click();
    await waitFor(() => f.toasts.length === 1, 'Create should finish through the content listener');
    assert.equal(f.toasts[0], 'Saved via click');
    assert.equal(f.repository.files[solutionPath], initial);
    assert.match(f.repository.files[problemPath], /# \*\*Two Sum\*\*/);
    assert.match(f.repository.files[problemPath], /Find the matching pair/);
    assert.equal(
        Object.keys(f.repository.files).some(path => path.endsWith('.js')),
        false,
    );

    const notes = f.repository.files[problemPath].replace(
        '<!-- Add your thoughts, edge cases, mistakes -->',
        'Synthetic user notes: preserve this reasoning.',
    );
    f.repository.files[problemPath] = notes;
    const revised = `${initial}# Synthetic explanation added after solving.\n`;
    f.setEditor(revised);
    await f.click();
    await waitFor(() => f.toasts.length === 2, 'Update should finish through both handlers');
    assert.equal(f.toasts[1], 'Updated via click');
    assert.equal(f.repository.files[solutionPath], revised);
    assert.equal(f.repository.files[problemPath], notes);

    await f.click();
    await waitFor(() => f.toasts.length === 3, 'No-op should return its actual worker result');
    assert.equal(f.toasts[2], 'Already saved, nothing to update.');
    assert.equal(f.repository.publications, 2);
    assert.equal(f.repository.files[problemPath], notes);
    assert.deepEqual(
        f.requests.map(message => message.type),
        [
            'GET_EDITOR_CODE',
            'UPLOAD_PROBLEM',
            'GET_EDITOR_CODE',
            'UPLOAD_PROBLEM',
            'GET_EDITOR_CODE',
            'UPLOAD_PROBLEM',
        ],
    );
});

test('a toolbar comment edit waits for the earlier automatic submission and remains the final solution', async t => {
    const notes = '# Synthetic problem\n\n## Notes\nKeep my existing notes and date.\n';
    const f = await fixture(t, { [problemPath]: notes });
    const submitted = 'def solve():\n    return 42\n';
    const commented = `${submitted}# Explain the submitted solution.\n`;
    const request = (endpoint, requestId, data) => ({
        tabId: sender.tab.id,
        frameId: 0,
        documentId: sender.documentId,
        requestId,
        method: 'POST',
        url: `https://neetcode.io/api/${endpoint}`,
        requestBody: {
            raw: [{ bytes: new TextEncoder().encode(JSON.stringify({ data })).buffer }],
        },
    });
    f.worker.chrome.webRequest.onBeforeRequest.fire(
        request('executeCodeFunctionHttp', 'integrated-execution', {
            problemId: 'two-sum',
            rawCode: submitted,
            lang: 'Python',
        }),
    );
    const sync = request('githubFunctionHttp', 'integrated-sync', {
        functionId: 'commitToGitHub',
        problemId: 'two-sum',
        code: submitted,
        language: 'Python',
    });
    f.worker.chrome.webRequest.onBeforeRequest.fire(sync);

    f.setEditor(commented);
    await f.click();
    await waitFor(
        () => f.requests.some(message => message.type === 'UPLOAD_PROBLEM'),
        'Toolbar extraction should complete while the automatic result is pending',
    );
    // Let the real worker accept the payload, rather than asserting only dispatch order.
    await waitFor(
        () =>
            f.worker.evaluate(
                'saveReservations.some(entry => !entry.automatic && entry.state === "ready")',
            ),
        'The later toolbar save should be ready but queued',
    );
    assert.equal(f.repository.publications, 0);
    assert.equal(f.toasts.length, 0);
    f.setEditor('def solve():\n    return "later unsaved edit"\n');
    await f.worker.chrome.webRequest.onCompleted.fire({ ...sync, statusCode: 200 });
    await waitFor(() => f.toasts.length === 2, 'Both reserved saves should finish');

    assert.deepEqual(
        f.publications.map(files => files[solutionPath]),
        [submitted, commented],
    );
    assert.equal(f.repository.files[solutionPath], commented);
    assert.equal(f.repository.files[problemPath], notes);
    assert.deepEqual(Array.from(f.toasts), ['Successfully added to GitHub', 'Updated via click']);
    assert.equal(f.requests.filter(message => message.type === 'GET_EDITOR_CODE').length, 1);
});
