import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'kasumi-mcp.js');
const PACKAGE = JSON.parse(
  readFileSync(path.join(ROOT, 'package.json'), 'utf8'),
);
const SERVER_MANIFEST = JSON.parse(
  readFileSync(path.join(ROOT, 'server.json'), 'utf8'),
);
const README = readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const LICENSE = readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
const BIN_SOURCE = readFileSync(BIN, 'utf8');
const EXPECTED_TOOLS = [
  'kasumi_catalog',
  'publicpulse_demo',
  'hyperliquid_signals_demo',
  'publicpulse_snapshot',
  'hyperliquid_signals',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(
  predicate,
  { timeout = 5000, interval = 10, description = 'condition' } = {},
) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out after ${timeout}ms waiting for ${description}`,
      );
    }
    await sleep(interval);
  }
}

function baseEnv(extra = {}) {
  const env = { ...process.env };
  delete env.KASUMI_MCP_URL;
  return { ...env, ...extra };
}

async function startMockServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      const record = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        raw,
        body,
      };
      requests.push(record);
      try {
        handler(record, res);
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'text/plain' });
        }
        res.end(String(error));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    port,
    requests,
    async close() {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function startProxy({ args = [], env = {} } = {}) {
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    env: baseEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages = [];
  const unparsedLines = [];
  let stdoutRaw = '';
  let stdoutBuffer = '';
  let stderr = '';
  let closed = false;
  let closeInfo = null;

  const closePromise = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      closed = true;
      closeInfo = { code, signal };
      if (stdoutBuffer.trim()) {
        const line = stdoutBuffer.trim();
        stdoutBuffer = '';
        try {
          messages.push(JSON.parse(line));
        } catch {
          unparsedLines.push(line);
        }
      }
      resolve(closeInfo);
    });
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutRaw += chunk;
    stdoutBuffer += chunk;
    let index;
    while ((index = stdoutBuffer.indexOf('\n')) !== -1) {
      const line = stdoutBuffer.slice(0, index).replace(/\r$/, '');
      stdoutBuffer = stdoutBuffer.slice(index + 1);
      if (!line.trim()) {
        continue;
      }
      try {
        messages.push(JSON.parse(line));
      } catch {
        unparsedLines.push(line);
      }
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdin.on('error', () => {});

  return {
    child,
    messages,
    unparsedLines,
    get stdoutRaw() {
      return stdoutRaw;
    },
    get stderr() {
      return stderr;
    },
    get closed() {
      return closed;
    },
    send(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    sendLine(line) {
      child.stdin.write(line.endsWith('\n') ? line : `${line}\n`);
    },
    closeInput() {
      if (!child.stdin.writableEnded) {
        child.stdin.end();
      }
    },
    async waitForMessage(
      predicate,
      description = 'JSON-RPC message',
      timeout = 5000,
    ) {
      try {
        await waitUntil(() => messages.some(predicate), {
          timeout,
          description,
        });
      } catch (error) {
        throw new Error(
          `${error.message}; stdout=${JSON.stringify(stdoutRaw)} stderr=${JSON.stringify(stderr)}`,
        );
      }
      return messages.find(predicate);
    },
    async waitForCount(count, timeout = 5000) {
      try {
        await waitUntil(() => messages.length >= count, {
          timeout,
          description: `${count} stdout messages`,
        });
      } catch (error) {
        throw new Error(
          `${error.message}; stdout=${JSON.stringify(stdoutRaw)} stderr=${JSON.stringify(stderr)}`,
        );
      }
    },
    async waitForExit(timeout = 5000) {
      if (closed) {
        return closeInfo;
      }
      let timer;
      try {
        return await Promise.race([
          closePromise,
          new Promise((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    `Proxy did not exit within ${timeout}ms; stderr=${JSON.stringify(stderr)}`,
                  ),
                ),
              timeout,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    async dispose() {
      if (!closed) {
        child.stdin.destroy();
        child.kill('SIGKILL');
        await closePromise;
      }
    },
  };
}

function respondWithServer(res, body, serverName) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: body.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: serverName, version: '0.1.0' },
      },
    }),
  );
}

test('package metadata, MIT license, README, and MCP registry manifest are valid', () => {
  assert.equal(PACKAGE.name, 'kasumi-mcp');
  assert.equal(PACKAGE.type, 'module');
  assert.equal(PACKAGE.license, 'MIT');
  assert.equal(PACKAGE.engines.node, '>=18');
  assert.deepEqual(PACKAGE.bin, { 'kasumi-mcp': './bin/kasumi-mcp.js' });
  assert.equal(PACKAGE.dependencies, undefined);
  assert.equal(PACKAGE.devDependencies, undefined);

  assert.match(BIN_SOURCE, /^#!\/usr\/bin\/env node\n/);
  assert.notEqual(statSync(BIN).mode & 0o111, 0, 'bin must be executable');

  assert.equal(
    SERVER_MANIFEST.$schema,
    'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
  );
  assert.match(
    SERVER_MANIFEST.name,
    /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/,
  );
  assert.equal(SERVER_MANIFEST.version, PACKAGE.version);
  assert.ok(SERVER_MANIFEST.description.length > 0);
  assert.ok(SERVER_MANIFEST.description.length <= 100);
  assert.equal(SERVER_MANIFEST.websiteUrl, 'https://kasumi-lab.duckdns.org');
  assert.ok(
    SERVER_MANIFEST.remotes.some(
      (remote) =>
        remote.type === 'streamable-http' &&
        remote.url === 'https://kasumi-lab.duckdns.org/mcp',
    ),
  );
  const npmPackage = SERVER_MANIFEST.packages.find(
    (entry) =>
      entry.registryType === 'npm' && entry.identifier === PACKAGE.name,
  );
  assert.ok(npmPackage, 'server.json must reference npm package kasumi-mcp');
  assert.equal(npmPackage.version, PACKAGE.version);
  assert.equal(npmPackage.transport.type, 'stdio');

  for (const tool of EXPECTED_TOOLS) {
    assert.ok(README.includes(tool), `README must document ${tool}`);
  }
  for (const section of [
    'Claude Desktop',
    'Cursor',
    'OpenCode',
    'Claude Code',
  ]) {
    assert.ok(README.includes(section), `README must document ${section}`);
  }
  assert.ok(README.includes('npx -y kasumi-mcp'));
  assert.ok(README.includes('claude mcp add kasumi'));
  assert.ok(README.includes('"mcpServers"'));
  assert.ok(README.includes('"mcp"'));

  assert.match(LICENSE, /MIT License/);
  assert.match(LICENSE, /Permission is hereby granted/);
});

test('--help and --version exit cleanly with useful output', async () => {
  const help = startProxy({ args: ['--help'] });
  try {
    const helpExit = await help.waitForExit();
    assert.equal(helpExit.code, 0);
    assert.ok(help.stdoutRaw.includes('Usage: kasumi-mcp'));
    assert.ok(help.stdoutRaw.includes('--url'));
    assert.ok(help.stdoutRaw.includes('KASUMI_MCP_URL'));
    assert.ok(
      help.stdoutRaw.includes('https://kasumi-lab.duckdns.org/mcp'),
    );
    assert.ok(help.stdoutRaw.includes('kasumi_catalog'));
  } finally {
    await help.dispose();
  }

  const version = startProxy({ args: ['--version'] });
  try {
    const versionExit = await version.waitForExit();
    assert.equal(versionExit.code, 0);
    assert.equal(version.stdoutRaw.trim(), PACKAGE.version);
  } finally {
    await version.dispose();
  }
});

test('invalid CLI usage exits non-zero with a clear stderr message', async () => {
  const cases = [
    { args: ['--url'], pattern: /--url/ },
    { args: ['--nope'], pattern: /Unknown option/ },
    { args: ['--url', 'ftp://example.com/mcp'], pattern: /protocol/i },
  ];
  for (const { args, pattern } of cases) {
    const proxy = startProxy({ args });
    try {
      const exit = await proxy.waitForExit();
      assert.equal(exit.code, 2, `args=${args.join(' ')}`);
      assert.match(proxy.stderr, pattern);
      assert.equal(proxy.messages.length, 0);
    } finally {
      await proxy.dispose();
    }
  }
});

test('stdio proxy forwards initialize, 202 notification, tools/list, and tools/call', async () => {
  const tools = EXPECTED_TOOLS.map((name) => ({
    name,
    description: `${name} mock tool`,
    inputSchema: { type: 'object', properties: {} },
  }));
  const mock = await startMockServer((req, res) => {
    const message = req.body;
    if (!message || typeof message !== 'object') {
      res.writeHead(400);
      res.end('invalid body');
      return;
    }
    if (message.method === 'initialize') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'mcp-session-id': 'session-abc',
      });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'kasumi-lab', version: '0.1.0' },
          },
        }),
      );
      return;
    }
    if (message.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (message.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: { tools },
        }),
      );
      return;
    }
    if (message.method === 'tools/call') {
      res.writeHead(200, { 'content-type': 'application/json' });
      const payload = {
        tool: message.params.name,
        args: message.params.arguments,
      };
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            structuredContent: payload,
          },
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `Method not found: ${message.method}` },
      }),
    );
  });

  const proxy = startProxy({ args: ['--url', mock.url] });
  try {
    proxy.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'kasumi-mcp-test', version: '1.0.0' },
      },
    });
    const init = await proxy.waitForMessage(
      (message) => message.id === 1,
      'initialize response',
    );
    assert.equal(init.jsonrpc, '2.0');
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'kasumi-lab');

    proxy.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await waitUntil(
      () =>
        mock.requests.some(
          (request) => request.body?.method === 'notifications/initialized',
        ),
      { description: 'notification forwarded to upstream' },
    );
    await sleep(75);
    assert.equal(
      proxy.messages.length,
      1,
      '202 notification must not produce stdout output',
    );

    proxy.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const list = await proxy.waitForMessage(
      (message) => message.id === 2,
      'tools/list response',
    );
    assert.deepEqual(
      list.result.tools.map((tool) => tool.name),
      EXPECTED_TOOLS,
    );

    proxy.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'kasumi_catalog', arguments: { verbose: true } },
    });
    const call = await proxy.waitForMessage(
      (message) => message.id === 3,
      'tools/call response',
    );
    assert.deepEqual(call.result.structuredContent, {
      tool: 'kasumi_catalog',
      args: { verbose: true },
    });

    const initRequest = mock.requests.find(
      (request) => request.body?.method === 'initialize',
    );
    const listRequest = mock.requests.find(
      (request) => request.body?.method === 'tools/list',
    );
    const callRequest = mock.requests.find(
      (request) => request.body?.method === 'tools/call',
    );
    assert.equal(mock.requests[0].method, 'POST');
    assert.equal(mock.requests[0].url, '/mcp');
    assert.equal(initRequest.headers['mcp-session-id'], undefined);
    assert.equal(listRequest.headers['mcp-session-id'], 'session-abc');
    assert.equal(callRequest.headers['mcp-session-id'], 'session-abc');
    assert.equal(
      listRequest.headers['mcp-protocol-version'],
      '2025-03-26',
    );
    assert.equal(listRequest.headers['content-type'], 'application/json');
    assert.ok(
      listRequest.headers.accept.includes('application/json') &&
        listRequest.headers.accept.includes('text/event-stream'),
    );
    assert.equal(initRequest.body.params.clientInfo.name, 'kasumi-mcp-test');
    assert.deepEqual(callRequest.body.params.arguments, { verbose: true });

    proxy.closeInput();
    const exit = await proxy.waitForExit();
    assert.equal(exit.code, 0);
    assert.equal(proxy.messages.length, 3);
    assert.equal(proxy.unparsedLines.length, 0);
    assert.equal(proxy.stderr, '');
  } finally {
    await proxy.dispose();
    await mock.close();
  }
});

test('202 and 204 notification responses produce no stdout output', async () => {
  const mock = await startMockServer((req, res) => {
    if (req.body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (req.body.method === 'notifications/cancelled') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({ jsonrpc: '2.0', id: req.body.id, result: { pong: true } }),
    );
  });
  const proxy = startProxy({ env: { KASUMI_MCP_URL: mock.url } });
  try {
    proxy.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    proxy.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 99 },
    });
    await waitUntil(() => mock.requests.length === 2, {
      description: 'both notifications forwarded',
    });
    await sleep(75);
    assert.equal(proxy.messages.length, 0);
    assert.equal(proxy.stdoutRaw, '');

    proxy.send({ jsonrpc: '2.0', id: 'after-notifications', method: 'ping' });
    const response = await proxy.waitForMessage(
      (message) => message.id === 'after-notifications',
      'ping response after notifications',
    );
    assert.deepEqual(response.result, { pong: true });

    proxy.closeInput();
    const exit = await proxy.waitForExit();
    assert.equal(exit.code, 0);
    assert.equal(proxy.stdoutRaw, `${JSON.stringify(response)}\n`);
  } finally {
    await proxy.dispose();
    await mock.close();
  }
});

test('KASUMI_MCP_URL override works and --url (space and equals forms) takes precedence', async () => {
  const envMock = await startMockServer((req, res) => {
    respondWithServer(res, req.body, 'env-server');
  });
  const flagMock = await startMockServer((req, res) => {
    respondWithServer(res, req.body, 'flag-server');
  });
  const proxies = [];
  try {
    const envProxy = startProxy({ env: { KASUMI_MCP_URL: envMock.url } });
    proxies.push(envProxy);
    envProxy.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const envInit = await envProxy.waitForMessage(
      (message) => message.id === 1,
      'env-configured initialize response',
    );
    assert.equal(envInit.result.serverInfo.name, 'env-server');
    assert.equal(envMock.requests.length, 1);
    assert.equal(flagMock.requests.length, 0);
    envProxy.closeInput();
    assert.equal((await envProxy.waitForExit()).code, 0);

    const flagProxy = startProxy({
      args: ['--url', flagMock.url],
      env: { KASUMI_MCP_URL: envMock.url },
    });
    proxies.push(flagProxy);
    flagProxy.send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
    const flagInit = await flagProxy.waitForMessage(
      (message) => message.id === 2,
      'flag-configured initialize response',
    );
    assert.equal(flagInit.result.serverInfo.name, 'flag-server');
    assert.equal(flagMock.requests.length, 1);
    assert.equal(envMock.requests.length, 1, 'env endpoint must not be called');
    flagProxy.closeInput();
    assert.equal((await flagProxy.waitForExit()).code, 0);

    const equalsProxy = startProxy({
      args: [`--url=${flagMock.url}`],
      env: { KASUMI_MCP_URL: envMock.url },
    });
    proxies.push(equalsProxy);
    equalsProxy.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'initialize',
      params: {},
    });
    const equalsInit = await equalsProxy.waitForMessage(
      (message) => message.id === 3,
      '--url= initialize response',
    );
    assert.equal(equalsInit.result.serverInfo.name, 'flag-server');
    assert.equal(flagMock.requests.length, 2);
    assert.equal(envMock.requests.length, 1);
    equalsProxy.closeInput();
    assert.equal((await equalsProxy.waitForExit()).code, 0);
  } finally {
    for (const proxy of proxies) {
      await proxy.dispose();
    }
    await envMock.close();
    await flagMock.close();
  }
});

test('upstream HTTP errors, JSON-RPC errors, and malformed input become clean envelopes', async () => {
  const mock = await startMockServer((req, res) => {
    const body = req.body || {};
    if (body.method === 'notifications/broken') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('notification exploded');
      return;
    }
    if (body.id === 10) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('database exploded');
      return;
    }
    if (body.id === 11) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          error: { code: -32602, message: 'Unknown tool: nope' },
        }),
      );
      return;
    }
    if (body.id === 12) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          error: {
            code: -32602,
            message: 'Invalid params: tool name required',
          },
        }),
      );
      return;
    }
    if (body.id === 13) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad gateway' }));
      return;
    }
    if (body.id === 14) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('');
      return;
    }
    if (body.id === 15) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('not-json');
      return;
    }
    res.writeHead(500);
    res.end('unexpected request');
  });

  const proxy = startProxy({ args: ['--url', mock.url] });
  try {
    proxy.send({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'kasumi_catalog', arguments: {} },
    });
    const httpError = await proxy.waitForMessage(
      (message) => message.id === 10,
      'HTTP 500 error envelope',
    );
    assert.equal(httpError.jsonrpc, '2.0');
    assert.equal(httpError.error.code, -32000);
    assert.match(httpError.error.message, /HTTP 500/);
    assert.match(httpError.error.message, /database exploded/);
    assert.equal(httpError.error.data.status, 500);
    assert.match(httpError.error.data.body, /database exploded/);

    proxy.send({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'nope', arguments: {} },
    });
    const forwardedHttpError = await proxy.waitForMessage(
      (message) => message.id === 11,
      'forwarded HTTP 400 JSON-RPC error',
    );
    assert.deepEqual(forwardedHttpError.error, {
      code: -32602,
      message: 'Unknown tool: nope',
    });

    proxy.send({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {},
    });
    const forwardedRpcError = await proxy.waitForMessage(
      (message) => message.id === 12,
      'forwarded HTTP 200 JSON-RPC error',
    );
    assert.equal(forwardedRpcError.error.code, -32602);
    assert.match(forwardedRpcError.error.message, /Invalid params/);

    proxy.send({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {},
    });
    const nonRpcError = await proxy.waitForMessage(
      (message) => message.id === 13,
      'HTTP 502 non-JSON-RPC error envelope',
    );
    assert.equal(nonRpcError.error.code, -32000);
    assert.match(nonRpcError.error.message, /HTTP 502/);
    assert.equal(nonRpcError.error.data.status, 502);

    proxy.send({ jsonrpc: '2.0', id: 14, method: 'tools/list' });
    const emptyError = await proxy.waitForMessage(
      (message) => message.id === 14,
      'empty 200 response error envelope',
    );
    assert.equal(emptyError.error.code, -32000);
    assert.match(emptyError.error.message, /empty response/i);

    proxy.send({ jsonrpc: '2.0', id: 15, method: 'tools/list' });
    const invalidJsonError = await proxy.waitForMessage(
      (message) => message.id === 15,
      'invalid JSON response error envelope',
    );
    assert.equal(invalidJsonError.error.code, -32000);
    assert.match(invalidJsonError.error.message, /invalid JSON/i);
    assert.equal(invalidJsonError.error.data.status, 200);

    proxy.sendLine('{not json');
    const parseError = await proxy.waitForMessage(
      (message) => message.id === null && message.error?.code === -32700,
      'parse error envelope',
    );
    assert.equal(parseError.error.code, -32700);
    assert.equal(parseError.error.message, 'Parse error');

    proxy.sendLine('42');
    const invalidRequest = await proxy.waitForMessage(
      (message) => message.id === null && message.error?.code === -32600,
      'invalid request envelope',
    );
    assert.equal(invalidRequest.error.code, -32600);
    assert.equal(invalidRequest.error.message, 'Invalid Request');

    proxy.send({ jsonrpc: '2.0', method: 'notifications/broken' });
    await waitUntil(
      () =>
        mock.requests.some(
          (request) => request.body?.method === 'notifications/broken',
        ),
      { description: 'broken notification forwarded' },
    );
    await sleep(75);

    proxy.closeInput();
    const exit = await proxy.waitForExit();
    assert.equal(exit.code, 0);
    assert.equal(proxy.messages.length, 8);
    assert.ok(
      proxy.messages.every(
        (message) =>
          message.jsonrpc === '2.0' &&
          Object.prototype.hasOwnProperty.call(message, 'id'),
      ),
      'notifications must never produce stdout messages',
    );
    assert.match(
      proxy.stderr,
      /notification notifications\/broken failed: Upstream HTTP 500/,
    );
    assert.equal(proxy.unparsedLines.length, 0);
  } finally {
    await proxy.dispose();
    await mock.close();
  }
});

test('network failure yields a clean upstream error envelope', async () => {
  const dead = await startMockServer(() => {});
  const deadUrl = dead.url;
  await dead.close();

  const proxy = startProxy({ args: ['--url', deadUrl] });
  try {
    proxy.send({ jsonrpc: '2.0', id: 21, method: 'tools/list' });
    const envelope = await proxy.waitForMessage(
      (message) => message.id === 21,
      'network error envelope',
    );
    assert.equal(envelope.jsonrpc, '2.0');
    assert.equal(envelope.error.code, -32000);
    assert.match(envelope.error.message, /Upstream request failed/i);

    proxy.closeInput();
    const exit = await proxy.waitForExit();
    assert.equal(exit.code, 0);
  } finally {
    await proxy.dispose();
  }
});

test('proxy forwards Streamable HTTP SSE responses as newline-delimited JSON', async () => {
  const mock = await startMockServer((req, res) => {
    const response = {
      jsonrpc: '2.0',
      id: req.body.id,
      result: {
        content: [{ type: 'text', text: 'sse-ok' }],
        structuredContent: { ok: true },
      },
    };
    const payload = JSON.stringify(response);
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    });
    res.write(': keep-alive\r\n\r\n');
    res.write(`event: message\r\ndata: ${payload.slice(0, 17)}`);
    setTimeout(() => {
      res.write(`${payload.slice(17)}\r\n\r\n`);
      res.end();
    }, 15);
  });

  const proxy = startProxy({ args: ['--url', mock.url] });
  try {
    proxy.send({
      jsonrpc: '2.0',
      id: 40,
      method: 'tools/call',
      params: { name: 'publicpulse_demo', arguments: {} },
    });
    const response = await proxy.waitForMessage(
      (message) => message.id === 40,
      'SSE response message',
    );
    assert.deepEqual(response.result.structuredContent, { ok: true });
    assert.equal(mock.requests[0].headers.accept.includes('text/event-stream'), true);

    proxy.closeInput();
    const exit = await proxy.waitForExit();
    assert.equal(exit.code, 0);
    assert.equal(proxy.messages.length, 1);
    assert.equal(proxy.unparsedLines.length, 0);
  } finally {
    await proxy.dispose();
    await mock.close();
  }
});

test('closing stdin immediately after requests still flushes responses before exit', async () => {
  const mock = await startMockServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: req.body.id,
          result: { delayed: true },
        }),
      );
    }, 40);
  });
  const proxy = startProxy({ args: ['--url', mock.url] });
  try {
    proxy.send({ jsonrpc: '2.0', id: 50, method: 'tools/list' });
    proxy.send({ jsonrpc: '2.0', id: 51, method: 'tools/list' });
    proxy.closeInput();
    const exit = await proxy.waitForExit();
    assert.equal(exit.code, 0);
    assert.deepEqual(
      proxy.messages.map((message) => message.id).sort((a, b) => a - b),
      [50, 51],
    );
    assert.ok(
      proxy.messages.every((message) => message.result.delayed === true),
    );
    assert.equal(proxy.unparsedLines.length, 0);
  } finally {
    await proxy.dispose();
    await mock.close();
  }
});
