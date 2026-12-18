const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const DEFAULT_STATE = {
  sources: [],
  activeSourceId: null,
  favorites: [],
  history: [],
  settings: {
    proxyMode: 'auto',
    outboundProxy: '',
  },
};

function getBuiltinDefaultSource() {
  const url = String(process.env.DEFAULT_SOURCE_URL || 'https://api.wujinapi.net/api.php/provide/vod')
    .trim()
    .replace(/\/+$/, '');
  if (!url) return null;
  const name = String(process.env.DEFAULT_SOURCE_NAME || '无尽资源(默认)').trim();
  const hash = crypto.createHash('sha1').update(url).digest('hex').slice(0, 12);
  const now = Date.now();
  return {
    id: `vod_${hash}`,
    name,
    kind: 'vod',
    format: 'applecms',
    url,
    isDefault: true,
    addedAt: now,
    lastLoadedAt: now,
  };
}

function cloneDefaults(seedDefault = true) {
  const def = seedDefault ? getBuiltinDefaultSource() : null;
  return {
    sources: def ? [def] : [],
    activeSourceId: def ? def.id : null,
    favorites: [],
    history: [],
    settings: { ...DEFAULT_STATE.settings },
  };
}

function ensureDataDir(dir = DATA_DIR) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function loadState(filePath = STATE_FILE, options = {}) {
  const seedDefault = options.seedDefault !== false;
  try {
    if (!fs.existsSync(filePath)) {
      return cloneDefaults(seedDefault);
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      sources: Array.isArray(parsed.sources) ? parsed.sources : [],
      activeSourceId: typeof parsed.activeSourceId === 'string' ? parsed.activeSourceId : null,
      favorites: Array.isArray(parsed.favorites) ? parsed.favorites : [],
      history: Array.isArray(parsed.history) ? parsed.history : [],
      settings: {
        ...DEFAULT_STATE.settings,
        ...(parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {}),
      },
    };
  } catch (err) {
    console.warn('[storage] Failed to load state.json, using defaults:', err.message);
    return cloneDefaults(seedDefault);
  }
}

function saveState(state, filePath = STATE_FILE) {
  ensureDataDir(path.dirname(filePath));
  const tmpFile = `${filePath}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpFile, filePath);
  return state;
}

module.exports = {
  DATA_DIR,
  STATE_FILE,
  getBuiltinDefaultSource,
  loadState,
  saveState,
};
