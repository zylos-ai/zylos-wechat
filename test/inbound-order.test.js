#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AccountManager } from '../src/lib/account-manager.js';
import { AccountStore } from '../src/lib/account-store.js';

const unhandled = [];
process.on('unhandledRejection', (reason) => unhandled.push(reason));

/**
 * Stub iLink API: each getupdates call returns the next batch, then holds the
 * long poll open (like the real server when nothing arrives).
 */
async function startApi(batches) {
  let call = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url !== '/ilink/bot/getupdates') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ret: 0 }));
        return;
      }
      const batch = batches[call];
      call += 1;
      if (!batch) return; // held open until the test stops the poller
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ret: 0, msgs: batch, get_updates_buf: `cursor-${call}` }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

const message = (id) => ({
  message_id: id,
  from_user_id: 'user@im.wechat',
  message_type: 1,
  message_state: 2,
  item_list: [{ type: 1, text_item: { text: `message ${id}` } }],
});

/** Run an AccountManager on a temp data dir until `done` settles. */
async function runManager(batches, handler, done) {
  const { server, baseUrl } = await startApi(batches);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-wechat-inbound-order-'));
  const manager = new AccountManager(dataDir);
  manager.on('error', () => {});
  try {
    const store = new AccountStore(dataDir);
    await store.init();
    await store.saveCredentials({
      normalizedId: 'acct1',
      accountId: 'acct1',
      token: 'stub-token',
      baseUrl,
      userId: 'bot@im.wechat',
      savedAt: 0,
    });
    await manager.init();
    await manager.startAll(handler);
    await Promise.race([
      done,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for batches')), 5_000)),
    ]);
  } finally {
    await manager.stopAll();
    server.closeAllConnections();
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

test('a slow batch is handled completely before the next batch starts', async () => {
  const events = [];
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });

  await runManager([[message(1)], [message(2)]], async (msgs) => {
    const id = msgs[0].message_id;
    events.push(`start ${id}`);
    // The first batch takes a while, as a media download would.
    if (id === 1) await new Promise((resolve) => setTimeout(resolve, 300));
    events.push(`end ${id}`);
    if (id === 2) finish();
  }, done);

  assert.deepEqual(events, ['start 1', 'end 1', 'start 2', 'end 2']);
});

test('a failing batch is logged and does not stop later batches', async () => {
  const handled = [];
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const logged = [];
  const consoleError = console.error;
  console.error = (...args) => logged.push(args.join(' '));

  try {
    await runManager([[message(1)], [message(2)]], async (msgs) => {
      const id = msgs[0].message_id;
      handled.push(id);
      if (id === 1) throw new Error('disk full');
      finish();
    }, done);
    // Let a rejection from the failed batch surface if nothing handled it.
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    console.error = consoleError;
  }

  assert.deepEqual(handled, [1, 2]);
  assert.deepEqual(unhandled, []);
  assert.ok(logged.some((line) => line.includes('disk full')), logged.join('\n'));
});
