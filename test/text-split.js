#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AccountStore } from '../src/lib/account-store.js';
import { TEXT_CHUNK_MAX_LENGTH, splitText } from '../src/lib/text-split.js';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Invariants every split must keep. */
function assertWellFormed(chunks, max) {
  for (const chunk of chunks) {
    assert.ok(chunk.length <= max, `chunk of ${chunk.length} exceeds ${max}`);
    assert.ok(chunk.trim(), 'no empty chunk');
    assert.doesNotMatch(chunk, LONE_SURROGATE, 'no half of a surrogate pair');
  }
}

/** Fence lines per chunk; a self-contained chunk has an even count. */
function fenceCount(chunk) {
  return (chunk.match(/^ {0,3}(?:`{3,}|~{3,})/gm) || []).length;
}

const squash = (text) => text.replace(/\s+/g, '');

test('text that fits is returned unchanged', () => {
  for (const text of ['hi', '  padded\n', 'x'.repeat(TEXT_CHUNK_MAX_LENGTH), '```\nopen fence']) {
    assert.deepEqual(splitText(text), [text]);
  }
});

test('cuts at a blank line before a line break, sentence or space', () => {
  const text = `${'a'.repeat(30)}\n\n${'b b. b'.repeat(4)}\n${'c'.repeat(30)}`;
  assert.deepEqual(splitText(text, 64), ['a'.repeat(30), `${'b b. b'.repeat(4)}\n${'c'.repeat(30)}`]);
});

test('cuts at a line break before a sentence or space', () => {
  const text = `${'one two. '.repeat(3)}three\n${'four five. '.repeat(4)}`.trim();
  assert.deepEqual(splitText(text, 48), [
    `${'one two. '.repeat(3)}three`,
    `${'four five. '.repeat(4)}`.trim(),
  ]);
});

test('cuts after the end of a sentence, keeping its punctuation', () => {
  assert.deepEqual(splitText('First sentence here. Second one is "longer"! Third and last words', 48), [
    'First sentence here. Second one is "longer"!',
    'Third and last words',
  ]);
  // Chinese has no spaces between sentences.
  const zh = '这是第一句话，内容比较长。这是第二句话吗？这是第三句话，它很长很长很长很长很长。';
  assert.deepEqual(splitText(zh, 24), ['这是第一句话，内容比较长。这是第二句话吗？', '这是第三句话，它很长很长很长很长很长。']);
});

test('a period inside a word or number is not a sentence end', () => {
  assert.deepEqual(splitText('version 1.2.3 of example.com was released today', 24), [
    'version 1.2.3 of',
    'example.com was released',
    'today',
  ]);
});

test('cuts at a space when there is no better boundary', () => {
  const words = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
  const chunks = splitText(words, 40);
  assertWellFormed(chunks, 40);
  for (const chunk of chunks) assert.match(chunk, /^word\d+( word\d+)*$/, 'words are never cut');
  assert.equal(chunks.join(' '), words);
});

test('ignores a boundary that would leave the chunk under 30% full', () => {
  const text = `ab cd ${'x'.repeat(60)}`;
  assert.deepEqual(splitText(text, 40), [text.slice(0, 40), text.slice(40)]);
});

test('a cut at the limit never splits a surrogate pair', () => {
  const emoji = '😀'.repeat(30);
  const chunks = splitText(emoji, 25);
  assertWellFormed(chunks, 25);
  assert.deepEqual(chunks.map((c) => c.length), [24, 24, 12]);
  assert.equal(chunks.join(''), emoji);

  const zh = `${'好'.repeat(3999)}😀继续`;
  assert.deepEqual(splitText(zh), ['好'.repeat(3999), '😀继续']);
});

test('a code block that starts late moves whole to the next chunk', () => {
  const intro = 'Here is the fix for the parser bug:';
  const code = '```js\nconst a = 1;\nconst b = 2;\n```';
  const chunks = splitText(`${intro}\n${code}\nDone.`, 60);
  assert.deepEqual(chunks, [intro, `${code}\nDone.`]);
});

test('a blank line inside a code block does not outrank a cut after the block', () => {
  const code = '```\nfirst();\n\nsecond();\n```';
  assert.deepEqual(splitText(`${code}\n${'After the block. '.repeat(2)}`.trim(), 48), [
    code,
    'After the block. After the block.',
  ]);
});

test('a block with only blank lines left after the cut is closed, not reopened empty', () => {
  const text = `\`\`\`\n${'x = 1\n'.repeat(6)}\n\`\`\``; // one character over the limit
  assert.deepEqual(splitText(text, text.length - 1), [`\`\`\`\n${'x = 1\n'.repeat(5)}x = 1\n\`\`\``]);
});

test('a long code block is closed and reopened with its fence line', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `  print(${i})`);
  const text = `Run this:\n\n\`\`\`python title="demo"\n${lines.join('\n')}\n\`\`\`\n\nThat is all.`;
  const chunks = splitText(text, 120);
  assertWellFormed(chunks, 120);
  assert.ok(chunks.length > 2);
  for (const [i, chunk] of chunks.entries()) {
    assert.equal(fenceCount(chunk) % 2, 0, `chunk ${i} closes every fence it opens`);
    if (i > 0) assert.ok(chunk.startsWith('```python title="demo"\n'), `chunk ${i} reopens the block`);
  }
  // Every code line arrives once, whole and in order, with its indentation.
  const received = chunks.flatMap((c) => c.split('\n')).filter((l) => l.startsWith('  print('));
  assert.deepEqual(received, lines);
  assert.ok(chunks.at(-1).endsWith('```\n\nThat is all.'));
});

test('tilde fences and longer backtick fences are closed with their own marker', () => {
  // A ``` line inside a ~~~ or ```` block (e.g. markdown shown as code) is content.
  for (const marker of ['~~~', '````']) {
    const body = Array.from({ length: 20 }, (_, i) => (i % 4 === 1 ? '```' : `line ${i} has \`\`\` inside`)).join('\n');
    const chunks = splitText(`${marker}\n${body}\n${marker}`, 100);
    assertWellFormed(chunks, 100);
    assert.ok(chunks.length > 2);
    for (const chunk of chunks) {
      assert.ok(chunk.startsWith(`${marker}\n`), chunk);
      assert.ok(chunk.endsWith(`\n${marker}`), chunk);
    }
  }
});

test('a line of triple-backtick inline code is not a fence', () => {
  const text = `\`\`\`npm install\`\`\` sets everything up.\n${'Then run the service. '.repeat(4)}`.trim();
  const chunks = splitText(text, 64);
  assertWellFormed(chunks, 64);
  assert.ok(chunks.every((c) => !c.endsWith('\n```')), 'no fence is closed');
  assert.equal(squash(chunks.join('')), squash(text));
});

test('no chunk starts with a blank line', () => {
  // A markdown hard line break: two spaces before the newline, cut at the sentence.
  const text = 'abcdefghij klmnopq.  \nrest of the message';
  assert.deepEqual(splitText(text, 20), ['abcdefghij klmnopq.', 'rest of the message']);
});

test('a closed code block does not affect later cuts', () => {
  const text = `\`\`\`\ncode\n\`\`\`\n${'after the block. '.repeat(6)}`.trim();
  const chunks = splitText(text, 64);
  assertWellFormed(chunks, 64);
  assert.ok(chunks[0].startsWith('```\ncode\n```'));
  assert.ok(chunks.slice(1).every((c) => !c.includes('```')));
});

/** Deterministic generator (Park-Miller) so a failing round is reproducible. */
function seededRandom(seed) {
  return (n) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
}

test('random text keeps all of its content, in order, within the limit', () => {
  const random = seededRandom(42);
  const pieces = ['word', '词语', '😀', ' ', ' ', '\n', '\n\n', '. ', '。', '!', 'x'.repeat(12)];
  for (let round = 0; round < 300; round++) {
    let text = '';
    const length = 50 + random(400);
    while (text.length < length) text += pieces[random(pieces.length)];
    const max = 16 + random(80);
    const chunks = splitText(text, max);
    assertWellFormed(chunks, max);
    assert.equal(squash(chunks.join('')), squash(text), `round ${round}`);
  }
});

test('random text with code blocks keeps every chunk self-contained', () => {
  const random = seededRandom(7);
  const prose = ['Some words here. ', '一些中文内容。', '\n', '\n\n', '😀 '];
  const code = ['  indented();', 'x = 1', '', '// 注释', 'y'.repeat(30)];
  const withoutFences = (text) => squash(text.replace(/^ {0,3}(?:`{3,}|~{3,}).*$/gm, ''));
  for (let round = 0; round < 300; round++) {
    let text = '';
    while (text.length < 100 + random(500)) {
      for (let i = random(6); i >= 0; i--) text += prose[random(prose.length)];
      const marker = ['```', '~~~', '````'][random(3)];
      const lines = Array.from({ length: random(12) }, () => code[random(code.length)]);
      text += `\n${marker}${random(2) ? 'js' : ''}\n${lines.join('\n')}\n${marker}\n`;
    }
    text = text.trim();
    const max = 40 + random(120);
    const chunks = splitText(text, max);
    assertWellFormed(chunks, max);
    for (const chunk of chunks) assert.equal(fenceCount(chunk) % 2, 0, `round ${round}: ${JSON.stringify(chunk)}`);
    assert.equal(withoutFences(chunks.join('\n')), withoutFences(text), `round ${round}`);
  }
});

test('rejects a limit too small to split safely', () => {
  for (const max of [0, 15, 20.5, NaN]) {
    assert.throws(() => splitText('text', max), RangeError, String(max));
  }
});

/** Run a command to completion without blocking the stub server in this process. */
function run(cmd, argv, opts) {
  return new Promise((resolve) => {
    const child = spawn(cmd, argv, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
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

test('scripts/send.js sends a long reply as boundary-split messages', async () => {
  const sent = [];
  const server = createServer((req, res) => {
    const body = [];
    req.on('data', (c) => body.push(c));
    req.on('end', () => {
      if (req.url === '/ilink/bot/sendmessage') sent.push(JSON.parse(Buffer.concat(body).toString('utf8')).msg);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ret: 0 }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-wechat-text-split-'));
  try {
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ admin: { enabled: false } }));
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

    const first = '这是一段很长的回答。'.repeat(397); // 3970 characters: with the second paragraph, over 4000
    const second = 'Second paragraph with a 😀 near the end.';
    const result = await run(process.execPath, [
      path.join(repoRoot, 'scripts/send.js'),
      '--account', 'acct1',
      '--to', 'user@im.wechat',
      '--context-token', 'stub-context-token',
      '--text', `${first}\n\n${second}`,
    ], { env: { ...process.env, ZYLOS_WECHAT_DATA_DIR: dataDir } });

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(sent.map((m) => m.item_list[0].text_item.text), [first, second]);
    assert.equal(new Set(sent.map((m) => m.client_id)).size, 2, 'each message has its own client_id');
    for (const msg of sent) {
      assert.equal(msg.to_user_id, 'user@im.wechat');
      assert.equal(msg.context_token, 'stub-context-token');
    }
  } finally {
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
