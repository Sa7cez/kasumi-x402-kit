#!/usr/bin/env node
/**
 * kasumi-mcp — zero-dependency stdio <-> Streamable HTTP MCP proxy for Kasumi Lab.
 *
 * Reads newline-delimited JSON-RPC 2.0 messages from stdin, forwards each
 * message to the upstream Streamable HTTP MCP endpoint (POST), and writes the
 * upstream JSON-RPC responses as newline-delimited JSON on stdout.
 */

import { readFileSync, realpathSync } from 'node:fs';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

export const DEFAULT_URL = 'https://kasumi-lab.duckdns.org/mcp';
const SERVER_NAME = 'kasumi-mcp';
const DEFAULT_VERSION = '0.1.0';

function loadPackageMeta() {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );
    return {
      name: typeof pkg.name === 'string' && pkg.name ? pkg.name : SERVER_NAME,
      version:
        typeof pkg.version === 'string' && pkg.version
          ? pkg.version
          : DEFAULT_VERSION,
    };
  } catch {
    return { name: SERVER_NAME, version: DEFAULT_VERSION };
  }
}

const PACKAGE = loadPackageMeta();

const HELP_TEXT = `kasumi-mcp ${PACKAGE.version} — zero-dependency stdio <-> Streamable HTTP MCP proxy for Kasumi Lab

Usage: kasumi-mcp [options]

Reads newline-delimited JSON-RPC 2.0 messages from stdin, forwards each message
to the upstream Streamable HTTP MCP endpoint, and writes JSON-RPC responses as
newline-delimited JSON to stdout. Notifications accepted with HTTP 202/204
produce no stdout output.

Options:
  --url <url>     Upstream MCP endpoint (default: ${DEFAULT_URL})
  -h, --help      Show this help message and exit
  -V, --version   Print the package version and exit

Environment:
  KASUMI_MCP_URL  Upstream MCP endpoint; --url takes precedence

Examples:
  npx -y kasumi-mcp
  kasumi-mcp --url http://127.0.0.1:8000/mcp
  KASUMI_MCP_URL=https://kasumi-lab.duckdns.org/mcp kasumi-mcp

Client configuration (Claude Desktop / Cursor):
  {"mcpServers":{"kasumi":{"command":"npx","args":["-y","kasumi-mcp"]}}}

Upstream tools: kasumi_catalog, publicpulse_demo, hyperliquid_signals_demo,
publicpulse_snapshot, hyperliquid_signals
`;

function writeStream(stream, text) {
  return new Promise((resolve) => {
    if (!stream || stream.destroyed || stream.writableEnded) {
      resolve();
      return;
    }
    try {
      stream.write(text, () => resolve());
    } catch {
      resolve();
    }
  });
}

export function normalizeUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('Missing endpoint URL');
  }
  const candidate = value.trim();
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid URL: ${candidate}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported URL protocol "${parsed.protocol}" (expected http: or https:)`,
    );
  }
  return parsed.toString();
}

export function parseArgs(argv, env = process.env) {
  let urlFlag = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--url') {
      const value = argv[index + 1];
      if (value === undefined || value === '' || value.startsWith('-')) {
        throw new Error('Missing value for --url');
      }
      urlFlag = value;
      index += 1;
    } else if (arg.startsWith('--url=')) {
      const value = arg.slice('--url='.length);
      if (!value) {
        throw new Error('Missing value for --url');
      }
      urlFlag = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  const envValue =
    typeof env.KASUMI_MCP_URL === 'string' ? env.KASUMI_MCP_URL.trim() : '';
  const url = normalizeUrl(urlFlag ?? (envValue || DEFAULT_URL));
  return { url };
}

function errorEnvelope(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) {
    error.data = data;
  }
  return {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error,
  };
}

function hasId(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.prototype.hasOwnProperty.call(value, 'id'),
  );
}

function isJsonRpcMessage(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      value.jsonrpc === '2.0' &&
      (Object.prototype.hasOwnProperty.call(value, 'result') ||
        Object.prototype.hasOwnProperty.call(value, 'error') ||
        typeof value.method === 'string'),
  );
}

function isJsonRpcResponse(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      value.jsonrpc === '2.0' &&
      Object.prototype.hasOwnProperty.call(value, 'id') &&
      (Object.prototype.hasOwnProperty.call(value, 'result') ||
        Object.prototype.hasOwnProperty.call(value, 'error')),
  );
}

function truncate(value, maxLength) {
  const text = String(value ?? '');
  return text.length <= maxLength
    ? text
    : `${text.slice(0, maxLength)}…`;
}

function cleanInline(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function runProxy(url) {
  const pending = new Set();
  let sessionId = null;
  let protocolVersion = null;
  let writeChain = Promise.resolve();

  const logDiagnostic = (message) => {
    try {
      process.stderr.write(`${SERVER_NAME}: ${message}\n`);
    } catch {
      // Ignore stderr failures.
    }
  };

  const enqueueOutput = (payload) => {
    const line = `${JSON.stringify(payload)}\n`;
    writeChain = writeChain
      .then(
        () =>
          new Promise((resolve) => {
            if (process.stdout.destroyed || process.stdout.writableEnded) {
              resolve();
              return;
            }
            try {
              process.stdout.write(line, () => resolve());
            } catch {
              resolve();
            }
          }),
      )
      .catch((error) => {
        logDiagnostic(`failed to write response: ${error?.message || error}`);
      });
    return writeChain;
  };

  const recordProtocolVersion = (payload) => {
    const items = Array.isArray(payload) ? payload : [payload];
    for (const item of items) {
      if (
        item &&
        typeof item === 'object' &&
        item.result &&
        typeof item.result === 'object' &&
        typeof item.result.protocolVersion === 'string' &&
        item.result.protocolVersion
      ) {
        protocolVersion = item.result.protocolVersion;
      }
    }
  };

  const emitUpstreamPayload = async (
    payload,
    { requestId, expectsResponse, status },
  ) => {
    const items = Array.isArray(payload) ? payload : [payload];
    let wroteAny = false;
    let wroteResponse = false;
    for (const item of items) {
      if (!isJsonRpcMessage(item)) {
        continue;
      }
      recordProtocolVersion(item);
      let message = item;
      if (
        message.error &&
        !Object.prototype.hasOwnProperty.call(message, 'id') &&
        requestId !== undefined &&
        requestId !== null
      ) {
        message = { ...message, id: requestId };
      }
      await enqueueOutput(message);
      wroteAny = true;
      if (isJsonRpcResponse(message)) {
        wroteResponse = true;
      }
    }
    if (!wroteAny) {
      if (expectsResponse) {
        const snippet = truncate(
          typeof payload === 'string' ? payload : JSON.stringify(payload),
          500,
        );
        await enqueueOutput(
          errorEnvelope(
            requestId ?? null,
            -32000,
            `Upstream returned a non-JSON-RPC response (HTTP ${status})`,
            { status, body: snippet },
          ),
        );
        return { wroteResponse: true };
      }
      return { wroteResponse: false };
    }
    if (expectsResponse && !wroteResponse) {
      await enqueueOutput(
        errorEnvelope(
          requestId ?? null,
          -32000,
          `Upstream returned no JSON-RPC response for the request (HTTP ${status})`,
        ),
      );
      return { wroteResponse: true };
    }
    return { wroteResponse };
  };

  const consumeEventStream = async (
    response,
    { requestId, expectsResponse },
  ) => {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let dataLines = [];
    let wroteResponse = false;
    let invalidReported = false;

    const dispatch = async () => {
      if (dataLines.length === 0) {
        return;
      }
      const data = dataLines.join('\n').trim();
      dataLines = [];
      if (!data || data === '[DONE]') {
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(data);
      } catch (error) {
        if (!invalidReported && expectsResponse) {
          invalidReported = true;
          wroteResponse = true;
          await enqueueOutput(
            errorEnvelope(
              requestId ?? null,
              -32000,
              `Upstream sent malformed SSE JSON: ${error?.message || error}`,
              { body: truncate(data, 500) },
            ),
          );
        } else {
          logDiagnostic(
            `ignoring malformed SSE event: ${error?.message || error}`,
          );
        }
        return;
      }
      const result = await emitUpstreamPayload(parsed, {
        requestId,
        expectsResponse,
        status: response.status,
      });
      if (result.wroteResponse) {
        wroteResponse = true;
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let newlineIndex;
        while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
          let line = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          if (line.endsWith('\r')) {
            line = line.slice(0, -1);
          }
          if (line === '') {
            await dispatch();
            continue;
          }
          if (line.startsWith(':')) {
            continue;
          }
          if (line.startsWith('data:')) {
            let data = line.slice(5);
            if (data.startsWith(' ')) {
              data = data.slice(1);
            }
            dataLines.push(data);
          }
        }
      }
      buffer += decoder.decode();
      if (buffer.length > 0) {
        let line = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
        if (line.startsWith('data:')) {
          let data = line.slice(5);
          if (data.startsWith(' ')) {
            data = data.slice(1);
          }
          dataLines.push(data);
        }
        await dispatch();
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore stream cleanup failures.
      }
    }
    return { wroteResponse };
  };

  const forwardMessage = async (message, rawBody) => {
    const isBatch = Array.isArray(message);
    const expectsResponse = isBatch
      ? message.some((item) => hasId(item))
      : hasId(message);
    const requestId = !isBatch && hasId(message) ? message.id : null;
    const method =
      !isBatch && typeof message.method === 'string'
        ? message.method
        : undefined;

    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'user-agent': `${SERVER_NAME}/${PACKAGE.version}`,
    };
    if (sessionId) {
      headers['mcp-session-id'] = sessionId;
    }
    if (protocolVersion) {
      headers['mcp-protocol-version'] = protocolVersion;
    }

    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: rawBody,
      });
    } catch (error) {
      const cause =
        error?.cause?.message ||
        error?.cause?.code ||
        error?.message ||
        String(error);
      if (expectsResponse) {
        await enqueueOutput(
          errorEnvelope(
            requestId,
            -32000,
            `Upstream request failed: ${cleanInline(cause)}`,
          ),
        );
      } else {
        logDiagnostic(
          `notification${method ? ` ${method}` : ''} failed: ${cleanInline(cause)}`,
        );
      }
      return;
    }

    const nextSession = response.headers.get('mcp-session-id');
    if (nextSession) {
      sessionId = nextSession;
    }

    const { status } = response;

    if (status === 202 || status === 204 || status === 205) {
      try {
        await response.arrayBuffer();
      } catch {
        // Body is not required for accepted/empty responses.
      }
      if (expectsResponse) {
        await enqueueOutput(
          errorEnvelope(
            requestId,
            -32000,
            `Upstream accepted the request with HTTP ${status} but returned no JSON-RPC response`,
          ),
        );
      }
      return;
    }

    if (!response.ok) {
      let text = '';
      try {
        text = await response.text();
      } catch (error) {
        logDiagnostic(
          `failed to read upstream error body: ${error?.message || error}`,
        );
      }
      const trimmed = text.trim();
      let parsed = null;
      if (trimmed) {
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          parsed = null;
        }
      }
      if (
        parsed !== null &&
        (isJsonRpcMessage(parsed) ||
          (Array.isArray(parsed) && parsed.some(isJsonRpcMessage)))
      ) {
        await emitUpstreamPayload(parsed, {
          requestId,
          expectsResponse,
          status,
        });
        return;
      }
      if (!expectsResponse) {
        logDiagnostic(
          `notification${method ? ` ${method}` : ''} failed: Upstream HTTP ${status}${trimmed ? `: ${cleanInline(truncate(trimmed, 300))}` : ''}`,
        );
        return;
      }
      const detail = truncate(trimmed, 500);
      const statusLabel = `${status}${response.statusText ? ` ${response.statusText}` : ''}`;
      const inlineDetail = cleanInline(detail);
      const errorMessage = inlineDetail
        ? `Upstream HTTP ${statusLabel}: ${inlineDetail}`
        : `Upstream HTTP ${statusLabel}`;
      await enqueueOutput(
        errorEnvelope(requestId, -32000, errorMessage, {
          status,
          body: detail,
        }),
      );
      return;
    }

    const contentType = (
      response.headers.get('content-type') || ''
    ).toLowerCase();
    if (contentType.includes('text/event-stream') && response.body) {
      const { wroteResponse } = await consumeEventStream(response, {
        requestId,
        expectsResponse,
      });
      if (expectsResponse && !wroteResponse) {
        await enqueueOutput(
          errorEnvelope(
            requestId ?? null,
            -32000,
            `Upstream returned an empty event stream (HTTP ${status})`,
          ),
        );
      }
      return;
    }

    let text = '';
    try {
      text = await response.text();
    } catch (error) {
      const detail = cleanInline(error?.message || String(error));
      if (expectsResponse) {
        await enqueueOutput(
          errorEnvelope(
            requestId,
            -32000,
            `Failed to read upstream response: ${detail}`,
          ),
        );
      } else {
        logDiagnostic(
          `notification${method ? ` ${method}` : ''} response read failed: ${detail}`,
        );
      }
      return;
    }

    const trimmed = text.trim();
    if (!trimmed) {
      if (expectsResponse) {
        await enqueueOutput(
          errorEnvelope(
            requestId ?? null,
            -32000,
            `Upstream returned an empty response (HTTP ${status})`,
          ),
        );
      }
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (expectsResponse) {
        await enqueueOutput(
          errorEnvelope(
            requestId ?? null,
            -32000,
            `Upstream returned invalid JSON (HTTP ${status})`,
            { status, body: truncate(trimmed, 500) },
          ),
        );
      } else {
        logDiagnostic(
          `notification${method ? ` ${method}` : ''} got invalid JSON response (HTTP ${status})`,
        );
      }
      return;
    }

    await emitUpstreamPayload(parsed, {
      requestId,
      expectsResponse,
      status,
    });
  };

  const processLine = (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      return Promise.resolve();
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      return enqueueOutput(
        errorEnvelope(null, -32700, 'Parse error', {
          detail: error?.message || String(error),
        }),
      );
    }
    if (parsed === null || typeof parsed !== 'object') {
      return enqueueOutput(errorEnvelope(null, -32600, 'Invalid Request'));
    }
    let task;
    task = forwardMessage(parsed, trimmed)
      .catch((error) => {
        logDiagnostic(`internal error: ${error?.stack || error}`);
        if (!Array.isArray(parsed) && hasId(parsed)) {
          return enqueueOutput(
            errorEnvelope(
              parsed.id,
              -32603,
              `Internal error: ${error?.message || error}`,
            ),
          );
        }
        return undefined;
      })
      .finally(() => {
        pending.delete(task);
      });
    pending.add(task);
    return task;
  };

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
    terminal: false,
  });

  const inputClosed = new Promise((resolve) => {
    rl.once('close', resolve);
    process.stdin.once('error', (error) => {
      logDiagnostic(`stdin error: ${error?.message || error}`);
      try {
        rl.close();
      } catch {
        // Ignore close failures.
      }
      resolve();
    });
  });

  rl.on('line', (line) => {
    processLine(line).catch((error) => {
      logDiagnostic(
        `unexpected line processing error: ${error?.message || error}`,
      );
    });
  });

  await inputClosed;
  while (pending.size > 0) {
    await Promise.allSettled([...pending]);
  }
  await writeChain;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes('--help') || argv.includes('-h')) {
    await writeStream(process.stdout, HELP_TEXT);
    return 0;
  }
  if (
    argv.includes('--version') ||
    argv.includes('-V') ||
    argv.includes('-v')
  ) {
    await writeStream(process.stdout, `${PACKAGE.version}\n`);
    return 0;
  }
  let options;
  try {
    options = parseArgs(argv, env);
  } catch (error) {
    await writeStream(
      process.stderr,
      `${SERVER_NAME}: ${error?.message || error}\nRun "${SERVER_NAME} --help" for usage.\n`,
    );
    return 2;
  }
  await runProxy(options.url);
  return 0;
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    try {
      return pathToFileURL(entry).href === import.meta.url;
    } catch {
      return false;
    }
  }
}

if (isMainModule()) {
  process.stdout.on('error', (error) => {
    if (error?.code === 'EPIPE') {
      process.exit(0);
    }
  });
  process.stderr.on('error', () => {});
  (async () => {
    try {
      const code = await main();
      process.exit(code);
    } catch (error) {
      await writeStream(
        process.stderr,
        `${SERVER_NAME}: fatal: ${error?.stack || error}\n`,
      );
      process.exit(1);
    }
  })();
}
