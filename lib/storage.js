const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const DEFAULT_PRESET_FILE = path.join(__dirname, 'default-sources.json');
const CURRENT_PRESET_VERSION = 1;

const DEFAULT_STATE = {
  sources: [],
  activeSourceId: null,
  favorites: [],
  history: [],
  seededPresetVersion: 0,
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

function loadPresetSources() {
  const now = Date.now();
  const def = getBuiltinDefaultSource();
  let presetList = [];
  try {
    if (fs.existsSync(DEFAULT_PRESET_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DEFAULT_PRESET_FILE, 'utf8'));
      if (Array.isArray(parsed)) presetList = parsed;
    }
  } catch (err) {
    console.warn('[storage] Failed to load default-sources.json:', err.message);
  }

  const out = [];
  const seen = new Set();

  if (def) {
    seen.add(`${def.kind}::${def.url}`);
    out.push(def);
  }

  for (const item of presetList) {
    if (!item || !item.url || !item.kind) continue;
    const key = `${item.kind}::${item.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      addedAt: now,
      lastLoadedAt: now,
      ...item,
    });
  }

  return out;
}

function cloneDefaults(seedDefault = true) {
  if (!seedDefault) {
    return {
      sources: [],
      activeSourceId: null,
      favorites: [],
      history: [],
      seededPresetVersion: 0,
      settings: { ...DEFAULT_STATE.settings },
    };
  }
  const preset = loadPresetSources();
  const def = getBuiltinDefaultSource();
  return {
    sources: preset,
    activeSourceId: def ? def.id : preset[0]?.id || null,
    favorites: [],
    history: [],
    seededPresetVersion: CURRENT_PRESET_VERSION,
    settings: { ...DEFAULT_STATE.settings },
  };
}

function ensureDataDir(dir = DATA_DIR) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function saveState(state, filePath = STATE_FILE) {
  ensureDataDir(path.dirname(filePath));
  const tmpFile = `${filePath}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpFile, filePath);
  return state;
}

function loadState(filePath = STATE_FILE, options = {}) {
  const seedDefault = options.seedDefault !== false;
  try {
    if (!fs.existsSync(filePath)) {
      const fresh = cloneDefaults(seedDefault);
      if (seedDefault) {
        try {
          saveState(fresh, filePath);
        } catch {
          // Ignore if read-only path
        }
      }
      return fresh;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const state = {
      sources: Array.isArray(parsed.sources) ? parsed.sources : [],
      activeSourceId: typeof parsed.activeSourceId === 'string' ? parsed.activeSourceId : null,
      favorites: Array.isArray(parsed.favorites) ? parsed.favorites : [],
      history: Array.isArray(parsed.history) ? parsed.history : [],
      seededPresetVersion: Number(parsed.seededPresetVersion) || 0,
      settings: {
        ...DEFAULT_STATE.settings,
        ...(parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {}),
      },
    };

    // Upgrade older single-source state.json once to include all bundled preset sources
    if (seedDefault && state.seededPresetVersion < CURRENT_PRESET_VERSION) {
      const preset = loadPresetSources();
      const existingKeys = new Set(state.sources.map((s) => `${s.kind}::${s.url || s.id}`));
      for (const item of preset) {
        const key = `${item.kind}::${item.url}`;
        if (!existingKeys.has(key)) {
          existingKeys.add(key);
          state.sources.push(item);
        }
      }
      if (!state.activeSourceId && state.sources.length > 0) {
        state.activeSourceId = state.sources[0].id;
      }
      state.seededPresetVersion = CURRENT_PRESET_VERSION;
      try {
        saveState(state, filePath);
      } catch {
        // Ignore if read-only path
      }
    }

    return state;
  } catch (err) {
    console.warn('[storage] Failed to load state.json, using defaults:', err.message);
    return cloneDefaults(seedDefault);
  }
}

module.exports = {
  DATA_DIR,
  STATE_FILE,
  CURRENT_PRESET_VERSION,
  getBuiltinDefaultSource,
  loadPresetSources,
  loadState,
  saveState,
};
