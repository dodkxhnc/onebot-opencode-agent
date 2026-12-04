import { OneBotClient } from '../src/snowluma.js';
import { resolveOneBotConfig } from '../src/config.js';

const [action, raw = '{}'] = process.argv.slice(2);
if (!action || !/^[a-zA-Z0-9_.]+$/.test(action)) {
  console.error('usage: node scripts/onebot-call.js <onebot-action> [json-params]');
  process.exit(2);
}
const params = JSON.parse(raw);
const client = new OneBotClient(resolveOneBotConfig());
console.log(JSON.stringify(await client.call(action, params)));
