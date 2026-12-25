// Runs inside the container under test, so that no port has to be published.
import assert from 'node:assert/strict';

const base = 'http://localhost:6060';
const { TOKEN, VERSION } = process.env;

const rpc = (method, params, token) =>
    fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            ...(token === undefined ? {} : { authorization: `Bearer ${token}` })
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    });

const health = await (await fetch(`${base}/healthz`)).json();
assert.deepEqual(health, { status: 'ok', name: 'arr-mcp', version: VERSION });

for (const token of [undefined, 'wrong-token']) {
    assert.equal((await rpc('tools/list', {}, token)).status, 401, `token ${token} must be refused`);
}

const listed = await rpc('tools/list', {}, TOKEN);
assert.equal(listed.status, 200);
const tools = (await listed.json()).result.tools.map(t => t.name);
for (const name of ['get_library', 'search_media', 'add_media', 'get_stack_health', 'fetch_episode', 'get_transcript']) assert.ok(tools.includes(name), name);

const called = await (await rpc('tools/call', { name: 'get_library', arguments: { limit: 5 } }, TOKEN)).json();
assert.equal(called.result.isError ?? false, false, JSON.stringify(called.result.content));
assert.equal(called.result.structuredContent.total, 5000);
assert.equal(called.result.structuredContent.returned, 5);

// The web page: the new name, and no setup page that somebody could claim.
const page = await fetch(`${base}/ui`);
const html = await page.text();
assert.match(html, /<title>[^<]*· media-mcp<\/title>/);
assert.match(html, /href="https:\/\/github\.com\/DrMeosch\/media-mcp"/);
assert.doesNotMatch(html, /Set up media-mcp/);

console.log(`probe ok: version ${VERSION}, ${tools.length} tools, 5000 films`);
