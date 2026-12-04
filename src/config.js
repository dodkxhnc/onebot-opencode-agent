import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSON5 from 'json5';

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

export function readOpenCodeProviderByName(name) {
  if (!name) return undefined;
  const configPath = process.env.OPENCODE_CONFIG_PATH
    || path.join(os.homedir(), '.config/opencode/opencode.jsonc');
  const authPath = process.env.OPENCODE_AUTH_PATH
    || path.join(os.homedir(), '.local/share/opencode/auth.json');
  if (!fs.existsSync(configPath)) return undefined;
  const source = fs.readFileSync(configPath, 'utf8');
  const config = JSON5.parse(source);
  const auth = readJson(authPath);
  const provider = config.providers?.[name];
  const key = auth?.[name]?.key || provider?.settings?.apiKey;
  if (!provider?.settings?.baseURL || !key) return undefined;
  return { baseUrl: provider.settings.baseURL, apiKey: key };
}

export function loadOneBotToken(configDir, kind = 'http') {
  if (!configDir) return '';
  let files;
  try {
    files = fs.readdirSync(configDir)
      .filter((name) => /^onebot(?:_.*)?\.json$/i.test(name))
      .sort((left, right) => Number(right !== 'onebot.json') - Number(left !== 'onebot.json'));
  } catch {
    return '';
  }
  for (const file of files) {
    const config = readJson(path.join(configDir, file));
    const networks = config?.networks;
    const adapters = (kind === 'ws' ? networks?.wsServers : networks?.httpServers) || [];
    const token = adapters.find((adapter) => adapter?.enabled !== false && adapter?.accessToken)?.accessToken;
    if (token) return token;
  }
  return '';
}

// Backwards-compatible alias for OneBot runtimes that store accessToken in onebot.json
export const loadSnowLumaToken = loadOneBotToken;

export function resolveOneBotConfig(env = process.env) {
  const httpUrl = env.ONEBOT_HTTP_URL || env.SNOWLUMA_HTTP_URL || 'http://127.0.0.1:3000/';
  const wsUrl = env.ONEBOT_WS_URL || env.SNOWLUMA_WS_URL || 'ws://127.0.0.1:3001/';
  const explicitToken = env.ONEBOT_TOKEN || env.SNOWLUMA_TOKEN || '';
  const configDir = env.ONEBOT_CONFIG_DIR || env.SNOWLUMA_CONFIG_DIR || '';
  return {
    httpUrl,
    wsUrl,
    token: explicitToken,
    tokenProvider: (kind) => explicitToken || loadOneBotToken(configDir, kind),
  };
}
