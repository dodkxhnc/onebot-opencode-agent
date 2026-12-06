import path from 'node:path';
import { readOpenCodeProviderByName } from '../src/config.js';
import {
  DEFAULT_STICKERS_DIR,
  loadStickers,
  saveSticker,
  updateStickerMeta,
  removeSticker,
  summarizeStickers,
  enrichStickersWithLLM,
} from '../src/stickers.js';

const argv = process.argv.slice(2);
const cmd = argv[0] || 'list';
const flag = (name, fallback = '') => {
  const i = argv.indexOf(name);
  return i > 0 && argv[i + 1] != null ? argv[i + 1] : fallback;
};

if (cmd === 'list') {
  const items = loadStickers(DEFAULT_STICKERS_DIR);
  if (argv.includes('--json')) {
    console.log(JSON.stringify(items, null, 2));
  } else if (!items.length) {
    console.log('(表情包库为空，可用 save 命令偷存群里好玩的动画表情)');
  } else if (argv.includes('--raw')) {
    for (const x of items) {
      console.log(`- ${x.name} [${x.mood || '?'}:${x.intensity || '?'}] ${x.usage || ''} | tags:[${(x.tags || []).join(',')}] ${x.desc || ''}`);
    }
  } else {
    console.log(summarizeStickers(DEFAULT_STICKERS_DIR, 200, { maxChars: 0 }));
  }
  process.exit(0);
}

if (cmd === 'save') {
  const srcPath = argv[1];
  const name = flag('--name');
  const tags = flag('--tags').split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  const desc = flag('--desc');
  const mood = flag('--mood');
  const intensity = flag('--intensity');
  const usage = flag('--usage');
  if (!srcPath || !name) {
    console.error('usage: node scripts/stickers.js save <image-path> --name <名称> [--mood calm|speechless|grumpy|berserk|shock|happy|chill|soft] [--intensity 1|2|3] [--usage "何时发/潜台词"] [--tags a,b] [--desc 画面说明]');
    process.exit(2);
  }
  const result = saveSticker({
    srcPath: path.resolve(srcPath),
    name,
    tags,
    desc,
    mood,
    intensity,
    usage,
    dir: DEFAULT_STICKERS_DIR,
  });
  console.log(JSON.stringify(result));
  process.exit(0);
}

if (cmd === 'meta') {
  const name = argv[1];
  if (!name) {
    console.error('usage: node scripts/stickers.js meta <名称> [--mood ...] [--intensity 1|2|3] [--usage "..."] [--tags a,b] [--desc "..."]');
    process.exit(2);
  }
  const patch = {};
  if (argv.includes('--mood')) patch.mood = flag('--mood');
  if (argv.includes('--intensity')) patch.intensity = flag('--intensity');
  if (argv.includes('--usage')) patch.usage = flag('--usage');
  if (argv.includes('--desc')) patch.desc = flag('--desc');
  if (argv.includes('--tags')) patch.tags = flag('--tags').split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  console.log(JSON.stringify(updateStickerMeta(name, patch, DEFAULT_STICKERS_DIR)));
  process.exit(0);
}

if (cmd === 'enrich') {
  const force = argv.includes('--force');
  const providerName = flag('--provider', process.env.MEMORY_DISTILL_PROVIDER || process.env.RUNNER_MODEL_PROVIDER || '');
  const model = flag('--model', process.env.MEMORY_DISTILL_MODEL || process.env.RUNNER_MODEL_ID || '');
  const provider = readOpenCodeProviderByName(providerName);
  if (!provider || !model) {
    console.error(JSON.stringify({ error: `Provider "${providerName}" or model "${model}" not configured` }));
    process.exit(1);
  }
  const res = await enrichStickersWithLLM({ dir: DEFAULT_STICKERS_DIR, provider, model, force });
  console.log(JSON.stringify(res, null, 2));
  process.exit(0);
}

if (cmd === 'remove') {
  const name = argv[1];
  if (!name) {
    console.error('usage: node scripts/stickers.js remove <名称>');
    process.exit(2);
  }
  console.log(JSON.stringify(removeSticker(name, DEFAULT_STICKERS_DIR)));
  process.exit(0);
}

console.error(`Unknown command: ${cmd}`);
process.exit(2);
