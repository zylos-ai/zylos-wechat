#!/usr/bin/env node
/**
 * Tests that the C4 send path (scripts/send.js) honours the configured CDN base.
 *
 * The lower-level client/upload helpers were already covered, but send.js built its
 * WeChatApiClient without cdnBaseUrl, so media sends always used the compiled-in default
 * CDN regardless of wechat.cdnBaseUrl. Test 1 runs the real script against local stub
 * servers and asserts the upload lands on the configured host.
 *
 * Test 2 is a cheap drift guard for the other places that construct clients from config.
 */

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
let failed = 0;

function assert(condition, msg) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${msg}`);
  } else {
    failed++;
    console.error(`  ✗ ${msg}`);
  }
}

/**
 * Run a command to completion. Must stay async: the stub servers live in this process,
 * so a blocking spawnSync would stall their event loop and every request would time out.
 */
function run(cmd, argv, opts, input = '') {
  return new Promise((resolve) => {
    const child = spawn(cmd, argv, { ...opts, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

/** Start an HTTP server on an ephemeral port, recording every request. */
function startServer(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url });
      handler(req, res, Buffer.concat(chunks));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, requests, port: server.address().port });
    });
  });
}

console.log('Test 1: media send uploads to the configured CDN base');
{
  const api = await startServer((req, res, body) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/ilink/bot/getuploadurl') {
      // No upload_full_url: forces the URL to be built from the client's cdnBaseUrl.
      res.end(JSON.stringify({ ret: 0, upload_param: 'stub-upload-param' }));
    } else if (req.url === '/ilink/bot/sendmessage') {
      const { msg } = JSON.parse(body);
      messages.push(msg);
      res.end(JSON.stringify({ ret: messages.length === failMessage ? 400 : 0 }));
    } else {
      res.end(JSON.stringify({ ret: 0 }));
    }
  });

  const cdn = await startServer((req, res) => {
    res.setHeader('x-encrypted-param', 'stub-download-param');
    res.end('');
  });

  const messages = [];
  let failMessage = 0;
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'wechat-send-cdn-')));
  mkdirSync(join(dataDir, 'accounts'), { recursive: true });
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    admin: { enabled: false },
    wechat: {
      apiBase: `http://127.0.0.1:${api.port}`,
      cdnBaseUrl: `http://127.0.0.1:${cdn.port}/c2c`,
    },
  }));

  const { AccountStore } = await import('../src/lib/account-store.js');
  const store = new AccountStore(dataDir);
  await store.init();
  await store.saveCredentials({
    normalizedId: 'acct1',
    accountId: 'acct1',
    token: 'stub-token',
    baseUrl: `http://127.0.0.1:${api.port}`,
    userId: 'bot@im.wechat',
    savedAt: 0,
  });

  const filePath = join(dataDir, 'report.txt');
  writeFileSync(filePath, Buffer.from('test-payload'));

  const result = await run(process.execPath, [
    join(repoRoot, 'scripts/send.js'),
    '--to', 'user@im.wechat',
    '--text', `[MEDIA:file]${filePath}`,
    '--context-token', 'stub-context-token',
    '--account', 'acct1',
  ], {
    env: { ...process.env, ZYLOS_WECHAT_DATA_DIR: dataDir },
  });

  assert(result.status === 0, `send.js exits 0 (got ${result.status}, stderr: ${result.stderr.trim()})`);
  assert(cdn.requests.length === 1, `configured CDN received the upload (got ${cdn.requests.length} requests)`);
  assert(
    cdn.requests[0]?.url.startsWith('/c2c/upload?'),
    `upload path built from cdnBaseUrl (got ${cdn.requests[0]?.url})`
  );
  assert(
    api.requests.some((r) => r.url === '/ilink/bot/sendmessage'),
    'message was sent after upload'
  );

  const { ContextTokenStore } = await import('../src/lib/context-tokens.js');
  const tokens = ContextTokenStore.fromDisk(join(dataDir, 'context-tokens.json'));
  tokens.set('acct1', 'user@im.wechat', 'stub-context-token');
  tokens.flush();

  const endpoint = 'acct1|to:user@im.wechat';
  const input = {
    version: 1, c4_id: 1, channel: 'wechat', endpoint_id: endpoint,
    session_group: 'wechat:dm-acct1:user:im.wechat',
  };
  const sender = join(repoRoot, 'scripts/send.js');
  const opts = { env: { ...process.env, ZYLOS_WECHAT_DATA_DIR: dataDir } };
  const send = (content, attachments) => run(process.execPath, [sender], opts, JSON.stringify({
    ...input, content, attachments,
  }));
  const types = () => messages.map(message => message.item_list.map(item => item.type).join(',')).join('/');
  const image = { kind: 'image', path: filePath, name: 'image.png' };
  const file = { kind: 'file', path: filePath, name: 'caller-name.pdf' };

  messages.length = 0;
  const longBody = 'a'.repeat(4000) + 'b';
  const withImage = await send(longBody, [image]);
  assert(withImage.status === 0 && types() === '1/1/2', 'long body is chunked before the native image');
  assert(messages.slice(0, 2).map(msg => msg.item_list[0].text_item.text).join('') === longBody,
    'body chunks preserve the full text');

  messages.length = 0;
  const filesOnly = await send('', [file, image]);
  assert(filesOnly.status === 0 && types() === '4/2', 'files-only delivery keeps input order and omits empty text');
  assert(messages[0]?.item_list[0].file_item.file_name === file.name, 'file uses the caller name instead of the path basename');

  messages.length = 0;
  const badPath = join(dataDir, 'linked.txt');
  symlinkSync(filePath, badPath);
  const beforeRejections = api.requests.length;
  const rejected = await send('body', [file, { ...file, path: badPath }]);
  const tooMany = await send('', Array(11).fill(file));
  const wrongShape = await send('', [{ ...file, name: '../report.pdf' }]);
  const outside = await send('body', [{ ...file, path: process.execPath }]);
  assert(rejected.status === 1 && /Attachment 2 of 2 refused/.test(rejected.stderr),
    'rejects the second source before delivering the body or first file');
  assert(tooMany.status === 1 && wrongShape.status === 1 && outside.status === 1
    && api.requests.length === beforeRejections, 'invalid descriptors and sources cause no WeChat API requests');

  failMessage = 3;
  const failed = await send('body', [file, image, file]);
  assert(failed.status === 1 && /Attachment 2 of 3 send failed. Confirmed sent: 1/.test(failed.stderr)
    && types() === '1/4/2', 'mid-batch failure reports progress and stops the batch without replay');
  failMessage = 0;

  messages.length = 0;
  const plainPacket = await send(' plain packet ');
  const legacyPacket = await send('[MEDIA:file]' + filePath);
  const oldArgv = await run(process.execPath, [sender, endpoint, 'argv text'], opts);
  const rawStdin = await run(process.execPath, [sender, endpoint], opts, ' raw stdin \n');
  assert([plainPacket, legacyPacket, oldArgv, rawStdin].every(result => result.status === 0)
    && types() === '1/4/1/1', 'plain packets, packet legacy media, old argv, and raw stdin still send');
  assert(messages[0]?.item_list[0].text_item.text === 'plain packet'
    && messages[3]?.item_list[0].text_item.text === 'raw stdin', 'plain sends keep legacy whitespace handling');

  api.server.close();
  cdn.server.close();
}

console.log('Test 2: config-driven client construction sites pass cdnBaseUrl');
{
  for (const file of ['scripts/send.js', 'src/index.js', 'src/admin.js']) {
    const source = readFileSync(join(repoRoot, file), 'utf8');
    assert(source.includes('cdnBaseUrl'), `${file} wires cdnBaseUrl from config`);
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
