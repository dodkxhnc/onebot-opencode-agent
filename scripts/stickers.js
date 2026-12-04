import path from 'node:path';
import { DEFAULT_STICKERS_DIR, loadStickers, saveSticker, removeSticker, summarizeStickers } from '../src/stickers.js';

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
  } else {
    console.log(summarizeStickers(DEFAULT_STICKERS_DIR, 100));
  }
  process.exit(0);
}

if (cmd === 'save') {
  const srcPath = argv[1];
  const name = flag('--name');
  const tags = flag('--tags').split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  const desc = flag('--desc');
  if (!srcPath || !name) {
    console.error('usage: node scripts/stickers.js save <image-path> --name <名称> [--tags 搞笑,猫] [--desc 画面说明]');
    process.exit(2);
  }
  const result = saveSticker({ srcPath: path.resolve(srcPath), name, tags, desc, dir: DEFAULT_STICKERS_DIR });
  console.log(JSON.stringify(result));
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
