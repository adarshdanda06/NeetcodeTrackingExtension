const test = require('node:test');
const assert = require('node:assert/strict');
const {
    workerFixture,
    configure,
    problemSender,
    payload,
} = require('./helpers/worker-harness.cjs');
const { gitRepository } = require('./helpers/git-repository.cjs');

const sender = { ...problemSender, documentId: 'fifo-problem-document' };
const solutionPath = `${payload.category}/${payload.title}/solution.py`;
const problemPath = `${payload.category}/${payload.title}/problem.md`;
const flush = () => new Promise(resolve => setImmediate(resolve));
const requestBody = data => ({
    raw: [{ bytes: new TextEncoder().encode(JSON.stringify({ data })).buffer }],
});

async function fixture(options = {}) {
    const server = gitRepository(options.repository);
    const published = [];
    const f = workerFixture({
        globals: options.globals,
        fetch: async (url, init) => {
            const result = options.fetch
                ? await options.fetch(url, init, server)
                : await server.fetch(url, init);
            if (init.method === 'PATCH') published.push(server.files[solutionPath]);
            return result;
        },
    });
    await configure(f);
    return { f, server, published };
}

function execute(f, id, code, language = 'Python') {
    f.chrome.webRequest.onBeforeRequest.fire({
        tabId: sender.tab.id,
        frameId: 0,
        documentId: sender.documentId,
        requestId: `execute-${id}`,
        method: 'POST',
        url: 'https://neetcode.io/api/executeCodeFunctionHttp',
        requestBody: requestBody({ problemId: payload.title, rawCode: code, lang: language }),
    });
}

function beginSync(f, id, code, language = 'Python') {
    f.chrome.webRequest.onBeforeRequest.fire({
        tabId: sender.tab.id,
        frameId: 0,
        documentId: sender.documentId,
        requestId: `sync-${id}`,
        method: 'POST',
        url: 'https://neetcode.io/api/githubFunctionHttp',
        requestBody: requestBody({
            functionId: 'commitToGitHub',
            problemId: payload.title,
            code,
            language,
        }),
    });
}

async function completeSync(f, id, statusCode = 200) {
    const previous = f.sent.length;
    await f.chrome.webRequest.onCompleted.fire({
        tabId: sender.tab.id,
        frameId: 0,
        documentId: sender.documentId,
        requestId: `sync-${id}`,
        statusCode,
        url: 'https://neetcode.io/api/githubFunctionHttp',
    });
    return f.sent.slice(previous).find(([, message]) => message.type === 'CODE_DATA')?.[1];
}

async function manual(f) {
    const previous = f.sent.length;
    await f.chrome.action.onClicked.fire({ id: sender.tab.id, url: sender.url });
    const message = f.sent
        .slice(previous)
        .find(([, entry]) => entry.type === 'MANUAL_TRIGGER')?.[1];
    assert.ok(message, 'Manual extraction should be delivered without waiting for older saves');
    return message;
}

function upload(f, message, code, extension = 'py') {
    assert.ok(message, 'Automatic extraction should be delivered when its sync succeeds');
    return f.request(
        {
            type: 'UPLOAD_PROBLEM',
            uploadTicket: message.uploadTicket,
            payload: {
                ...payload,
                files: payload.files.map(file =>
                    file.kind === 'solution' ? { ...file, content: code, extension } : file,
                ),
            },
        },
        sender,
    );
}

async function assertWaiting(promise, server) {
    let settled = false;
    promise.then(() => {
        settled = true;
    });
    await flush();
    assert.equal(settled, false, 'A later upload must wait for the earlier reservation');
    assert.equal(server.publications, 0);
}

test('FIFO keeps an earlier manual snapshot ahead of a later automatic save', async () => {
    const { f, server, published } = await fixture();
    const first = await manual(f);
    execute(f, 'new', 'new automatic code');
    beginSync(f, 'new', 'new automatic code');
    const second = await completeSync(f, 'new');
    const later = upload(f, second, 'new automatic code');
    await assertWaiting(later, server);
    assert.equal((await upload(f, first, 'old manual code')).ok, true);
    assert.equal((await later).ok, true);
    assert.deepEqual(published, ['old manual code', 'new automatic code']);
    assert.equal(server.files[solutionPath], 'new automatic code');
});

test('FIFO keeps an earlier automatic snapshot ahead of a later manual save', async () => {
    const { f, server, published } = await fixture();
    execute(f, 'old', 'old automatic code');
    beginSync(f, 'old', 'old automatic code');
    const second = await manual(f);
    const later = upload(f, second, 'new manual code');
    await assertWaiting(later, server);
    const first = await completeSync(f, 'old');
    assert.equal((await upload(f, first, 'old automatic code')).ok, true);
    assert.equal((await later).ok, true);
    assert.deepEqual(published, ['old automatic code', 'new manual code']);
    assert.equal(server.files[solutionPath], 'new manual code');
});

test('FIFO publishes both automatic snapshots in execution order after reverse sync completion', async () => {
    const { f, server, published } = await fixture();
    execute(f, 'first', 'first code');
    beginSync(f, 'first', 'first code');
    execute(f, 'second', 'second code');
    beginSync(f, 'second', 'second code');
    const second = await completeSync(f, 'second');
    const later = upload(f, second, 'second code');
    await assertWaiting(later, server);
    const first = await completeSync(f, 'first');
    assert.equal((await upload(f, first, 'first code')).ok, true);
    assert.equal((await later).ok, true);
    assert.deepEqual(published, ['first code', 'second code']);
});

test('overlapping executions retain their languages when commit requests begin later', async () => {
    const { f, server } = await fixture();
    execute(f, 'javascript', 'const answer = 42;', 'JavaScript');
    execute(f, 'typescript', 'const answer = 42;', 'TypeScript');
    beginSync(f, 'javascript', 'const answer = 42;', 'JavaScript');
    beginSync(f, 'typescript', 'const answer = 42;', 'TypeScript');
    const first = await completeSync(f, 'javascript');
    const second = await completeSync(f, 'typescript');
    assert.equal(first?.language, 'JavaScript');
    assert.equal(second?.language, 'TypeScript');
    assert.equal((await upload(f, first, first.code, 'js')).ok, true);
    assert.equal((await upload(f, second, second.code, 'ts')).ok, true);
    const folder = `${payload.category}/${payload.title}`;
    assert.equal(server.files[`${folder}/solution.js`], 'const answer = 42;');
    assert.equal(server.files[`${folder}/solution.ts`], 'const answer = 42;');
});

test('a failed older GitHub sync releases a waiting newer manual upload', async () => {
    const { f, server, published } = await fixture();
    execute(f, 'failed', 'failed code');
    beginSync(f, 'failed', 'failed code');
    const second = await manual(f);
    const later = upload(f, second, 'new code');
    await assertWaiting(later, server);
    await completeSync(f, 'failed', 500);
    assert.equal((await later).ok, true);
    assert.deepEqual(published, ['new code']);
});

test('an execution transport error immediately releases a waiting newer manual upload', async () => {
    const { f, server } = await fixture();
    execute(f, 'failed', 'failed code');
    const second = await manual(f);
    const later = upload(f, second, 'new code');
    await assertWaiting(later, server);
    await f.chrome.webRequest.onErrorOccurred.fire({
        tabId: sender.tab.id,
        requestId: 'execute-failed',
        documentId: sender.documentId,
        url: 'https://neetcode.io/api/executeCodeFunctionHttp',
    });
    assert.equal((await later).ok, true);
    assert.equal(server.files[solutionPath], 'new code');
});

test('an unchanged older save releases the next reservation without an extra commit', async () => {
    const { f, server, published } = await fixture({
        repository: { existing: { [solutionPath]: 'old code', [problemPath]: '# Existing notes' } },
    });
    const first = await manual(f);
    const second = await manual(f);
    const later = upload(f, second, 'new code');
    await assertWaiting(later, server);
    const earlier = await upload(f, first, 'old code');
    assert.equal(earlier.ok, true);
    assert.equal(earlier.unchanged, true);
    assert.equal((await later).ok, true);
    assert.deepEqual(published, ['new code']);
    assert.equal(server.files[problemPath], '# Existing notes');
});

test('expired abandoned reservations release newer uploads without replaying old work', async () => {
    let now = Date.now();
    class Clock extends Date {
        static now() {
            return now;
        }
    }
    const { f, server } = await fixture({ globals: { Date: Clock } });
    const abandoned = await manual(f);
    now += 1000;
    const second = await manual(f);
    const later = upload(f, second, 'new code');
    await assertWaiting(later, server);
    now += 29001;
    await f.evaluate('expireSaveReservations()');
    assert.equal((await later).ok, true);
    assert.equal(server.files[solutionPath], 'new code');
    const stale = await upload(f, abandoned, 'old code');
    assert.equal(stale.ok, false);
    assert.equal(server.publications, 1);
});

test('an unsuccessful execution HTTP response immediately releases its reservation', async () => {
    const { f, server } = await fixture();
    execute(f, 'rejected', 'rejected code');
    const second = await manual(f);
    const later = upload(f, second, 'new code');
    await assertWaiting(later, server);
    await f.chrome.webRequest.onCompleted.fire({
        tabId: sender.tab.id,
        requestId: 'execute-rejected',
        documentId: sender.documentId,
        statusCode: 500,
        url: 'https://neetcode.io/api/executeCodeFunctionHttp',
    });
    assert.equal((await later).ok, true);
    assert.equal(server.files[solutionPath], 'new code');
});

test('an older upload failure releases the next save without publishing a partial snapshot', async () => {
    let rejectNext = true;
    const { f, server, published } = await fixture({
        fetch: async (url, init, repository) => {
            if (rejectNext) {
                rejectNext = false;
                throw new Error('Synthetic network failure');
            }
            return repository.fetch(url, init);
        },
    });
    const first = await manual(f);
    const second = await manual(f);
    const later = upload(f, second, 'new code');
    await assertWaiting(later, server);
    const failed = await upload(f, first, 'old code');
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, 'NETWORK_ERROR');
    assert.equal((await later).ok, true);
    assert.deepEqual(published, ['new code']);
});

test('a completed automatic save does not block a later identical submission or its no-op result', async () => {
    const { f, server } = await fixture();
    execute(f, 'first', 'same code');
    beginSync(f, 'first', 'same code');
    const first = await completeSync(f, 'first');
    assert.equal((await upload(f, first, 'same code')).ok, true);
    execute(f, 'repeat', 'same code');
    beginSync(f, 'repeat', 'same code');
    const repeat = await completeSync(f, 'repeat');
    const result = await upload(f, repeat, 'same code');
    assert.equal(result.ok, true);
    assert.equal(result.unchanged, true);
    assert.equal(server.publications, 1);
});

test('invalid older payload cancels immediately and releases the next valid snapshot', async () => {
    const { f, server } = await fixture();
    const first = await manual(f);
    const second = await manual(f);
    const later = upload(f, second, 'new code');
    await assertWaiting(later, server);
    const invalid = await f.request(
        {
            type: 'UPLOAD_PROBLEM',
            uploadTicket: first.uploadTicket,
            payload: { ...payload, title: '../unsafe' },
        },
        sender,
    );
    assert.equal(invalid.error.code, 'INVALID_UPLOAD');
    assert.equal((await later).ok, true);
    assert.equal(server.files[solutionPath], 'new code');
    assert.equal(server.publications, 1);
});

test('navigation during dispatched publication reports uncertainty even if GitHub publishes', async () => {
    const configured = await fixture({
        fetch: async (url, init, server) => {
            if (init.method === 'PATCH') {
                f.chrome.tabs.onUpdated.fire(7, {
                    url: 'https://neetcode.io/problems/other-problem',
                });
            }
            return server.fetch(url, init);
        },
    });
    const f = configured.f;
    const first = await manual(f);
    const result = await upload(f, first, 'captured code');
    assert.equal(result.error.code, 'SAVE_UNCONFIRMED');
    for (let i = 0; i < 8; i++) await flush();
    assert.equal(configured.server.files[solutionPath], 'captured code');
    assert.equal(configured.server.publications, 1);
});

test('ordinary Run and intermediate callable responses never reserve or release saves', async () => {
    const { f, server } = await fixture();
    f.chrome.webRequest.onBeforeRequest.fire({
        ...sender,
        tabId: 7,
        frameId: 0,
        documentId: sender.documentId,
        requestId: 'run',
        url: 'https://neetcode.io/api/runCodeFunctionHttp',
        method: 'POST',
        requestBody: requestBody({ problemId: payload.title, rawCode: 'run code', lang: 'python' }),
    });
    const first = await manual(f);
    assert.equal((await upload(f, first, 'manual code')).ok, true);
    execute(f, 'waiting', 'submitted code');
    const second = await manual(f);
    const later = upload(f, second, 'next manual code');
    await f.chrome.webRequest.onCompleted.fire({
        tabId: 7,
        documentId: sender.documentId,
        requestId: 'callable',
        url: 'https://neetcode.io/api/callableFunctionHttp',
        statusCode: 200,
    });
    let finished = false;
    later.then(() => {
        finished = true;
    });
    await flush();
    assert.equal(finished, false);
    await f.chrome.webRequest.onErrorOccurred.fire({
        tabId: 7,
        documentId: sender.documentId,
        requestId: 'execute-waiting',
        url: 'https://neetcode.io/api/executeCodeFunctionHttp',
    });
    assert.equal((await later).ok, true);
    assert.equal(server.publications, 2);
});
