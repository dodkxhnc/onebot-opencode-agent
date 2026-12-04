import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sendGroupText, parseTextSegments } from '../src/outbox.js';
import { saveSticker, findSticker, removeSticker } from '../src/stickers.js';

function tempLedger() {
  const directory = fs.mkdtempSync(path.join(process.env.OPENCODE_TMPDIR || os.tmpdir(), 'snowluma-outbox-'));
  return { directory, ledgerFile: path.join(directory, 'ledger.jsonl'), stickersDir: path.join(directory, 'stickers') };
}

function fakeClient({ known = [], fail = false } = {}) {
  const calls = [];
  let nextId = 999;
  return {
    calls,
    async call(action, params) {
      calls.push({ action, params });
      if (action === 'get_msg') {
        if (fail || !known.includes(params.message_id)) throw new Error('message not found');
        return { message_id: params.message_id, time: 1795872811 };
      }
      if (action === 'send_group_msg' || action === 'send_private_msg') return { message_id: nextId++ };
      throw new Error(`unexpected action ${action}`);
    },
  };
}

function ledgerLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// Minimal valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

test('reply uses the numeric message id after confirming it exists', async () => {
  const { directory, ledgerFile } = tempLedger();
  try {
    const client = fakeClient({ known: [-1849549331] });
    const receipt = await sendGroupText(
      { group_id: '300002', key: 'k-quote', text: '在', reply_to: '-1849549331' },
      { client, ledgerFile },
    );
    const get = client.calls.find((call) => call.action === 'get_msg');
    assert.deepEqual(get.params, { message_id: -1849549331 });
    const send = client.calls.find((call) => call.action === 'send_group_msg');
    assert.deepEqual(send.params.message, [
      { type: 'reply', data: { id: '-1849549331' } },
      { type: 'text', data: { text: '在' } },
    ]);
    assert.equal(receipt.status, 'sent');
    assert.equal(receipt.reply_to, '-1849549331');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('an unresolvable quote target is rejected before anything is sent', async () => {
  const { directory, ledgerFile } = tempLedger();
  try {
    const client = fakeClient({ known: [-1849549331] });
    await assert.rejects(
      sendGroupText({ group_id: '300002', key: 'k-bad-quote', text: '在', reply_to: '46496' }, { client, ledgerFile }),
      /Reply target 46496 not found/,
    );
    assert.equal(client.calls.some((call) => call.action === 'send_group_msg'), false);
    assert.equal(ledgerLines(ledgerFile).length, 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a verified quote is not resent when the same key repeats', async () => {
  const { directory, ledgerFile } = tempLedger();
  try {
    const client = fakeClient({ known: [-1849549331] });
    const input = { group_id: '300002', key: 'k-once', text: '在', reply_to: '-1849549331' };
    await sendGroupText(input, { client, ledgerFile });
    const again = await sendGroupText(input, { client, ledgerFile });
    assert.equal(again.duplicate, true);
    assert.equal(client.calls.filter((call) => call.action === 'send_group_msg').length, 1);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a plain message skips the quote lookup', async () => {
  const { directory, ledgerFile } = tempLedger();
  try {
    const client = fakeClient();
    await sendGroupText({ group_id: '300002', key: 'k-plain', text: '在' }, { client, ledgerFile });
    assert.deepEqual(client.calls.map((call) => call.action), ['send_group_msg']);
    assert.deepEqual(client.calls[0].params.message, [{ type: 'text', data: { text: '在' } }]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('texts sends multiple bubbles with pacing, quoting only the first, and deduplicates by key', async () => {
  const { directory, ledgerFile } = tempLedger();
  try {
    const client = fakeClient({ known: [-1849549331] });
    const delays = [];
    const input = {
      group_id: '300002',
      key: 'k-multi',
      texts: ['早早早～', '一大早群里就这么热闹呀', '我蹲旁边看你们聊hh'],
      reply_to: '-1849549331',
    };
    const receipt = await sendGroupText(input, {
      client,
      ledgerFile,
      sleep: async (ms) => { delays.push(ms); },
      random: () => 0.5,
    });
    assert.equal(receipt.status, 'sent');
    assert.deepEqual(receipt.message_ids, [999, 1000, 1001]);
    assert.equal(receipt.message_id, undefined);
    assert.equal(delays.length, 2);
    assert.ok(delays.every((ms) => ms >= 500 && ms <= 1600));

    const sends = client.calls.filter((c) => c.action === 'send_group_msg');
    assert.equal(sends.length, 3);
    assert.deepEqual(sends[0].params.message, [
      { type: 'reply', data: { id: '-1849549331' } },
      { type: 'text', data: { text: '早早早～' } },
    ]);
    assert.deepEqual(sends[1].params.message, [{ type: 'text', data: { text: '一大早群里就这么热闹呀' } }]);
    assert.deepEqual(sends[2].params.message, [{ type: 'text', data: { text: '我蹲旁边看你们聊hh' } }]);

    const again = await sendGroupText(input, { client, ledgerFile, sleep: async () => {} });
    assert.equal(again.duplicate, true);
    assert.equal(client.calls.filter((c) => c.action === 'send_group_msg').length, 3);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('texts rejects more than 4 bubbles or empty items before sending', async () => {
  const { directory, ledgerFile } = tempLedger();
  try {
    const client = fakeClient();
    await assert.rejects(
      sendGroupText({ group_id: '300002', key: 'k-too-many', texts: ['1', '2', '3', '4', '5'] }, { client, ledgerFile }),
      /1 to 4/,
    );
    await assert.rejects(
      sendGroupText({ group_id: '300002', key: 'k-empty-item', texts: ['hi', '   '] }, { client, ledgerFile }),
      /Invalid text/,
    );
    assert.equal(client.calls.length, 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('parseTextSegments parses inline [face:id] tokens cleanly', () => {
  assert.deepEqual(parseTextSegments('笑死我了[face:178]真的假的[face:319]'), [
    { type: 'text', data: { text: '笑死我了' } },
    { type: 'face', data: { id: '178' } },
    { type: 'text', data: { text: '真的假的' } },
    { type: 'face', data: { id: '319' } },
  ]);
  assert.deepEqual(parseTextSegments('[face:178]'), [{ type: 'face', data: { id: '178' } }]);
});

test('sticker library saves, deduplicates, sends with texts, and removes cleanly', async () => {
  const { directory, ledgerFile, stickersDir } = tempLedger();
  try {
    const src = path.join(directory, 'cat.png');
    fs.writeFileSync(src, TINY_PNG);
    const saved = saveSticker({ srcPath: src, name: '已老实猫猫', tags: ['猫', '搞笑'], desc: '流泪猫猫头', dir: stickersDir });
    assert.equal(saved.duplicate, false);
    const dup = saveSticker({ srcPath: src, name: '重复猫', dir: stickersDir });
    assert.equal(dup.duplicate, true);
    assert.equal(findSticker('猫', stickersDir).name, '已老实猫猫');

    const client = fakeClient();
    const receipt = await sendGroupText(
      { group_id: '300002', key: 'k-sticker', texts: ['哈哈笑死'], sticker: '已老实猫猫' },
      { client, ledgerFile, stickersDir, sleep: async () => {} },
    );
    assert.equal(receipt.status, 'sent');
    assert.equal(receipt.sticker, '已老实猫猫');
    const sends = client.calls.filter((c) => c.action === 'send_group_msg');
    assert.equal(sends.length, 2);
    assert.equal(sends[1].params.message[0].type, 'image');
    assert.ok(sends[1].params.message[0].data.file.startsWith('base64://'));

    const removed = removeSticker('已老实猫猫', stickersDir);
    assert.equal(removed.removed, true);
    assert.equal(findSticker('已老实猫猫', stickersDir), null);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('private messages send via send_private_msg with multi-bubble, quote check, and mutual exclusion', async () => {
  const { directory, ledgerFile } = tempLedger();
  try {
    const client = fakeClient({ known: [555111] });
    await assert.rejects(
      sendGroupText({ group_id: '300002', user_id: '100001', key: 'k-both', text: 'hi' }, { client, ledgerFile }),
      /not both/,
    );

    const input = {
      user_id: '100001',
      key: 'k-priv-1',
      texts: ['在呀[face:175]', '私聊也能收到啦'],
      reply_to: '555111',
    };
    const receipt = await sendGroupText(input, { client, ledgerFile, sleep: async () => {} });
    assert.equal(receipt.status, 'sent');
    assert.equal(receipt.chat_type, 'private');
    assert.equal(receipt.user_id, '100001');
    assert.equal(receipt.group_id, undefined);
    const sends = client.calls.filter((c) => c.action === 'send_private_msg');
    assert.equal(sends.length, 2);
    assert.equal(sends[0].params.user_id, '100001');
    assert.deepEqual(sends[0].params.message, [
      { type: 'reply', data: { id: '555111' } },
      { type: 'text', data: { text: '在呀' } },
      { type: 'face', data: { id: '175' } },
    ]);
    const again = await sendGroupText(input, { client, ledgerFile, sleep: async () => {} });
    assert.equal(again.duplicate, true);
    assert.equal(client.calls.filter((c) => c.action === 'send_private_msg').length, 2);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
