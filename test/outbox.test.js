import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sendGroupText, parseTextSegments } from '../src/outbox.js';
import {
  saveSticker,
  findSticker,
  removeSticker,
  updateStickerMeta,
  summarizeStickers,
  enrichStickersWithLLM,
} from '../src/stickers.js';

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
        return { message_id: params.message_id, time: 1_800_000_000 };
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
    const client = fakeClient({ known: [-40001] });
    const receipt = await sendGroupText(
      { group_id: '300002', key: 'k-quote', text: '在', reply_to: '-40001' },
      { client, ledgerFile },
    );
    const get = client.calls.find((call) => call.action === 'get_msg');
    assert.deepEqual(get.params, { message_id: -40001 });
    const send = client.calls.find((call) => call.action === 'send_group_msg');
    assert.deepEqual(send.params.message, [
      { type: 'reply', data: { id: '-40001' } },
      { type: 'text', data: { text: '在' } },
    ]);
    assert.equal(receipt.status, 'sent');
    assert.equal(receipt.reply_to, '-40001');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('an unresolvable quote target is rejected before anything is sent', async () => {
  const { directory, ledgerFile } = tempLedger();
  try {
    const client = fakeClient({ known: [-40001] });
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
    const client = fakeClient({ known: [-40001] });
    const input = { group_id: '300002', key: 'k-once', text: '在', reply_to: '-40001' };
    await sendGroupText(input, { client, ledgerFile });
    const again = await sendGroupText(input, { client, ledgerFile });
    assert.equal(again.duplicate, true);
    assert.equal(client.calls.filter((call) => call.action === 'send_group_msg').length, 1);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a mute between bubbles stops the remaining QQ writes without recording a send failure', async (t) => {
  const { directory, ledgerFile } = tempLedger();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const client = fakeClient();
  const input = { group_id: '300002', key: 'mute-between', texts: ['第一句', '第二句'] };
  let muted = false;
  const options = { client, ledgerFile, groupBlock: () => muted && 'group_muted', sleep: async () => { muted = true; } };
  assert.deepEqual(await sendGroupText(input, options), { ok: false, blocked: 'group_muted', sent_count: 1 });
  assert.deepEqual(client.calls.map((c) => c.action), ['send_group_msg']);
  assert.deepEqual(ledgerLines(ledgerFile).map((line) => line.status), ['uncertain', 'sent', 'blocked']);
  muted = false;
  assert.equal((await sendGroupText(input, options)).duplicate, true);
  assert.equal(client.calls.length, 1);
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
    const client = fakeClient({ known: [-40001] });
    const delays = [];
    const input = {
      group_id: '300002',
      key: 'k-multi',
      texts: ['早早早～', '一大早群里就这么热闹呀', '我蹲旁边看你们聊hh'],
      reply_to: '-40001',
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
      { type: 'reply', data: { id: '-40001' } },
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

test('multi-sticker emotional combo, sticker_position before, pragmatic palette, and LLM enrich work cleanly', async () => {
  const { directory, ledgerFile, stickersDir } = tempLedger();
  try {
    const png1 = Buffer.concat([TINY_PNG, Buffer.from('a')]);
    const png2 = Buffer.concat([TINY_PNG, Buffer.from('b')]);
    const png3 = Buffer.concat([TINY_PNG, Buffer.from('c')]);
    const p1 = path.join(directory, 'happy.png');
    const p2 = path.join(directory, 'berserk.png');
    const p3 = path.join(directory, 'calm.png');
    fs.writeFileSync(p1, png1);
    fs.writeFileSync(p2, png2);
    fs.writeFileSync(p3, png3);

    saveSticker({ srcPath: p1, name: '乐开花蛙', mood: 'happy', intensity: 2, usage: '分享乐子开头', dir: stickersDir });
    saveSticker({ srcPath: p2, name: '开启狂暴模式', mood: 'berserk', intensity: 3, usage: '被气笑但无恶意', dir: stickersDir });
    saveSticker({ srcPath: p3, name: '开启冷静模式', mood: 'calm', intensity: 1, usage: '乌龙或看开秒切冷静', dir: stickersDir });

    const palette = summarizeStickers(stickersDir);
    assert.match(palette, /\[冷静\/乌龙\/看开\].*开启冷静模式\(轻·乌龙或看开秒切冷静\)/);
    assert.match(palette, /\[气笑\/狂暴\/崩溃\].*开启狂暴模式\(高·被气笑但无恶意\)/);
    assert.match(palette, /\[开心\/得意\/干饭\].*乐开花蛙\(中·分享乐子开头\)/);

    const upd = updateStickerMeta('开启冷静模式', { usage: '发现我也不会瞬间冷静' }, stickersDir);
    assert.equal(upd.updated, true);
    assert.equal(upd.item.usage, '发现我也不会瞬间冷静');

    const client = fakeClient({ known: [12345] });
    const delays = [];
    const combo = await sendGroupText(
      {
        group_id: '300001',
        key: 'k-combo-3',
        stickers: ['乐开花蛙', '开启狂暴模式', '开启冷静模式'],
        reply_to: '12345',
      },
      { client, ledgerFile, stickersDir, sleep: async (ms) => { delays.push(ms); }, random: () => 0.5 },
    );
    assert.equal(combo.status, 'sent');
    assert.deepEqual(combo.stickers, ['乐开花蛙', '开启狂暴模式', '开启冷静模式']);
    assert.equal(combo.texts.length, 0);
    assert.equal(delays.length, 2);
    const sends = client.calls.filter((c) => c.action === 'send_group_msg');
    assert.equal(sends.length, 3);
    assert.equal(sends[0].params.message[0].type, 'reply');
    assert.equal(sends[0].params.message[1].type, 'image');
    assert.equal(sends[1].params.message[0].type, 'image');
    assert.equal(sends[2].params.message[0].type, 'image');

    const beforeClient = fakeClient();
    await sendGroupText(
      {
        group_id: '300001',
        key: 'k-before',
        text: '算了我也不会',
        sticker: '开启冷静模式',
        sticker_position: 'before',
      },
      { client: beforeClient, ledgerFile, stickersDir, sleep: async () => {} },
    );
    assert.equal(beforeClient.calls[0].params.message[0].type, 'image');
    assert.equal(beforeClient.calls[1].params.message[0].type, 'text');

    await assert.rejects(
      sendGroupText({ group_id: '300001', key: 'k-4', stickers: ['乐开花蛙', '开启狂暴模式', '开启冷静模式', '乐开花蛙'] }, { client, ledgerFile, stickersDir }),
      /1 to 3/,
    );
    await assert.rejects(
      sendGroupText({ group_id: '300001', key: 'k-both-st', sticker: '乐开花蛙', stickers: ['开启冷静模式'] }, { client, ledgerFile, stickersDir }),
      /not both/,
    );

    const enrichRes = await enrichStickersWithLLM({
      dir: stickersDir,
      provider: { baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'test' },
      model: 'test-model',
      force: true,
      fetchImpl: async () => ({
        ok: true,
        async json() {
          return {
            choices: [{
              message: {
                content: JSON.stringify({
                  '开启狂暴模式': { mood: 'berserk', intensity: 3, usage: '气笑上头不带恶意' },
                }),
              },
            }],
          };
        },
      }),
    });
    assert.equal(enrichRes.updated, 1);
    assert.equal(findSticker('开启狂暴模式', stickersDir).usage, '气笑上头不带恶意');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
