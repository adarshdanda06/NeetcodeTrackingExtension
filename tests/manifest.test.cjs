/*
 * NeetcodeTrackingExtension/ -> tests/ -> manifest.test.cjs
 * Purpose: check shipped resources and absence of legacy credential exposure.
 * Agent skills: Manifest V3 JSON and extension package boundaries.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { root } = require('./helpers/extension-harness.cjs');
test('manifest loads settings and content script without any config file', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    assert.equal(manifest.options_ui?.page, 'options.html');
    assert.equal(manifest.options_ui.open_in_tab, true);
    assert.deepEqual(manifest.content_scripts[0].js, ['content-script.js']);
    assert.equal(manifest.content_scripts[0].all_frames, false);
    assert.equal(manifest.web_accessible_resources, undefined);
    assert.deepEqual(
        manifest.permissions.slice().sort(),
        ['scripting', 'storage', 'webRequest'].sort(),
    );
    assert.deepEqual(
        manifest.host_permissions.slice().sort(),
        ['https://api.github.com/*', 'https://neetcode.io/*'].sort(),
    );
    for (const resource of [
        manifest.options_ui.page,
        manifest.background.service_worker,
        ...manifest.content_scripts[0].js,
        'vault-crypto.js',
        'options.js',
        'options.css',
    ]) {
        assert.ok(fs.existsSync(path.join(root, resource)), `${resource} must be shipped`);
    }
});
test('untrusted content script has no credential, storage or authenticated networking code', () => {
    const source = fs.readFileSync(path.join(root, 'content-script.js'), 'utf8');
    assert.doesNotMatch(
        source,
        /config\.github|Authorization|api\.github\.com|chrome\.storage|\bfetch\s*\(/,
    );
    const options = fs.readFileSync(path.join(root, 'options.html'), 'utf8');
    assert.doesNotMatch(options, /<script[^>]*src=["']https?:|on(?:click|submit)=/i);
});
test('native form fallback cannot put the token into the URL', () => {
    const html = fs.readFileSync(path.join(root, 'options.html'), 'utf8');
    const input = html.match(/<input\b[^>]*id="github-token"[^>]*>/)[0];
    assert.doesNotMatch(input, /\bname\s*=/i);
});

test('minimum Chrome installation policy is consistent without rewriting verified-provider evidence', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    assert.equal(manifest.minimum_chrome_version, '156');
    const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
    const options = fs.readFileSync(path.join(root, 'options.html'), 'utf8');
    assert.match(readme, /Google Chrome 156 or newer/);
    assert.match(readme, /verification on 156 is pending/);
    assert.match(options, /Chrome 156 or newer is required/);
    assert.match(options, /verification on Chrome 156 is pending/);
    assert.match(options, /verified on Chrome 157/);
});

test('each manifest icon is a square PNG at its declared pixel size', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.icons, {
        16: 'icon-16.png',
        32: 'icon-32.png',
        48: 'icon-48.png',
        128: 'icon-128.png',
    });
    const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    let totalBytes = 0;
    for (const [size, filename] of Object.entries(manifest.icons)) {
        const png = fs.readFileSync(path.join(root, filename));
        assert.ok(png.length >= 33, 'PNG must contain its signature and IHDR');
        assert.deepEqual(png.subarray(0, 8), pngSignature);
        assert.equal(png.toString('ascii', 12, 16), 'IHDR');
        assert.equal(png.readUInt32BE(16), Number(size));
        assert.equal(png.readUInt32BE(20), Number(size));
        totalBytes += png.length;
    }
    assert.ok(totalBytes < 50000, 'Release icons should stay compact');
});
