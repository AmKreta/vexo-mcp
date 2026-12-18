import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

async function startServer() {
  const port = await freePort();
  const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined));
  Object.assign(env, {
    MCP_TRANSPORT: 'stdio',
    SVG_EDITOR_BRIDGE_PORT: String(port),
    MCP_SKILL_INDEX_TIMEOUT_MS: '2000',
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/index.js', import.meta.url))],
    cwd: process.cwd(),
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'skills-test', version: '1.0.0' });
  await client.connect(transport);
  return { client, port };
}

/**
 * A fake editor tab: `answer(method, params)` returns the command's result, or throws for an
 * error reply. Every command it gets is kept in `calls`.
 */
async function connectTab(port, answer) {
  const calls = [];
  // the bridge may still be starting when the client connects
  for (let attempt = 0; ; attempt++) {
    try {
      const socket = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: 'http://localhost:3000' });
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
      });
      socket.send(JSON.stringify({ type: 'hello', focused: true, info: { tabId: 'tab-test' } }));
      socket.on('message', async (data) => {
        const { id, method, params } = JSON.parse(data.toString());
        calls.push({ method, params });
        try {
          socket.send(JSON.stringify({ id, result: await answer(method, params) }));
        } catch (err) {
          socket.send(JSON.stringify({ id, error: err.message }));
        }
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { socket, calls };
    } catch (err) {
      if (attempt > 20) throw err;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

const parse = (result) => JSON.parse(result.content.at(-1).text);

const INDEX_SEARCH = {
  query: 'our brand titles',
  index: true,
  usedVectors: true,
  searchId: '7d1f5c0e-1a2b-4c3d-8e9f-001122334455',
  results: [
    {
      ref: 'my/brand-titles',
      title: 'Brand titles',
      description: 'Our title style',
      match: { section: 'rules', text: 'Titles in Inter Bold' },
      mine: true,
      score: 0.9,
    },
    {
      ref: 'design/kinetic-typography',
      title: 'Kinetic typography',
      category: 'Motion',
      description: 'Type that moves',
      score: 0.5,
    },
  ],
};

test('search_skills and load_skill use the skill index through the editor, else the bundled skills', async () => {
  const { client, port } = await startServer();
  let tab;
  try {
    // no editor connected: the bundled keyword search
    const bundled = parse(await client.callTool({ name: 'search_skills', arguments: { query: 'thumbnail' } }));
    assert.ok(bundled.results.length > 0);
    assert.ok(bundled.results.every((hit) => typeof hit.load === 'string' && !('score' in hit)));
    assert.equal(bundled.note, undefined);

    // my/ skills need the index
    const offline = await client.callTool({ name: 'load_skill', arguments: { name: 'my/brand-titles' } });
    assert.equal(offline.isError, true);
    assert.match(offline.content[0].text, /skill index, which is unavailable/);

    let indexReady = true;
    tab = await connectTab(port, (method, params) => {
      if (method === 'searchSkillIndex') return indexReady ? INDEX_SEARCH : { index: false, query: params.query, results: [] };
      if (method === 'loadSkillIndex') {
        if (params.name === 'my/brand-titles')
          return {
            index: true,
            name: 'my/brand-titles',
            title: 'Brand titles',
            guidance: '## Rules\nTitles in Inter Bold',
            sections: ['rules', 'examples'],
            related: [],
          };
        throw new Error('There is no skill called my/nope.');
      }
      if (method === 'recordSkillLoad') return { ok: true };
      throw new Error(`Unknown command "${method}"`);
    });

    // the index's results, compact: load (not ref), no score; editor areas from the bundled search
    const found = parse(await client.callTool({ name: 'search_skills', arguments: { query: 'our brand titles' } }));
    assert.deepEqual(found.results[0], {
      load: 'my/brand-titles',
      title: 'Brand titles',
      description: 'Our title style',
      match: { section: 'rules', text: 'Titles in Inter Bold' },
      mine: true,
    });
    assert.equal(found.results[1].load, 'design/kinetic-typography');
    assert.ok(found.results.every((hit) => !('score' in hit) && !('ref' in hit)));
    assert.match(found.note, /sections: \[match\.section\]/);
    assert.deepEqual(tab.calls.at(-1), {
      method: 'searchSkillIndex',
      params: { query: 'our brand titles', limit: 5 },
    });

    // a user's skill, in part, tied to the search that offered it
    const own = await client.callTool({
      name: 'load_skill',
      arguments: { name: 'my/brand-titles', sections: ['rules'] },
    });
    assert.equal(own.isError, undefined);
    assert.deepEqual(parse(own).sections, ['rules', 'examples']);
    assert.equal(parse(own).index, undefined);
    assert.deepEqual(tab.calls.at(-1), {
      method: 'loadSkillIndex',
      params: { name: 'my/brand-titles', sections: ['rules'], searchId: INDEX_SEARCH.searchId, rank: 1 },
    });
    const again = await client.callTool({
      name: 'load_skill',
      arguments: { name: 'my/brand-titles', sections: ['rules'] },
    });
    assert.match(again.content[0].text, /already loaded/);

    const missing = await client.callTool({ name: 'load_skill', arguments: { name: 'my/nope' } });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /no skill called nope/);

    // a whole design skill comes from the bundled catalog and is counted in the index
    const design = await client.callTool({
      name: 'load_skill',
      arguments: { name: 'design/kinetic-typography' },
    });
    assert.equal(design.isError, undefined);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(tab.calls.at(-1), {
      method: 'recordSkillLoad',
      params: { name: 'design/kinetic-typography', searchId: INDEX_SEARCH.searchId, rank: 2 },
    });

    // an index that isn't ready: the bundled search
    indexReady = false;
    const notReady = parse(await client.callTool({ name: 'search_skills', arguments: { query: 'thumbnail' } }));
    assert.equal(notReady.note, undefined);
    assert.ok(notReady.results.length > 0);
  } finally {
    tab?.socket.close();
    await client.close();
  }
});

test('an editor older than the server (no index commands) falls back to the bundled search', async () => {
  const { client, port } = await startServer();
  let tab;
  try {
    tab = await connectTab(port, (method) => {
      throw new Error(`Unknown command "${method}"; the editor may be older than the MCP server.`);
    });
    const result = parse(await client.callTool({ name: 'search_skills', arguments: { query: 'thumbnail' } }));
    assert.ok(result.results.length > 0);
    assert.equal(result.note, undefined);
    assert.equal(tab.calls[0].method, 'searchSkillIndex');
  } finally {
    tab?.socket.close();
    await client.close();
  }
});
