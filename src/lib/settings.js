import { kvs } from '@forge/kvs';
import { SECRET_NAMES, applyPlain, effectiveValue } from './settings-rules';

/**
 * Settings saved on the admin page, kept in the app's storage. Every function entry point loads
 * them once (see withSettings in src/index.js), and config.js reads them through `setting()`,
 * falling back to Forge variables and then defaults. Secrets use Forge's encrypted secret storage.
 */

const PLAIN_KEY = 'settings';
const secretKey = (name) => `settings-secret:${name}`;

// Loaded per invocation. Forge may reuse a warm runtime, so every entry point reloads.
let saved = {};
let secrets = {};

/** Read the saved settings into memory. Storage errors leave Forge variables in charge. */
export const loadSettings = async () => {
  try {
    const [plain, ...secretValues] = await Promise.all([
      kvs.get(PLAIN_KEY),
      ...SECRET_NAMES.map((name) => kvs.getSecret(secretKey(name))),
    ]);
    saved = plain || {};
    secrets = Object.fromEntries(SECRET_NAMES.map((name, i) => [name, secretValues[i]]).filter(([, value]) => value));
  } catch (error) {
    console.warn(`Could not load the app settings; using Forge variables: ${error.message}`);
    saved = {};
    secrets = {};
  }
};

/** The effective value of a setting (see settings-rules.js for the order). */
export const setting = (name) => effectiveValue({ ...saved, ...secrets }, process.env, name);

/** Wrap a Forge function so the saved settings are loaded before it runs. */
export const withSettings = (fn) => async (...args) => {
  await loadSettings();
  return fn(...args);
};

/** What's saved (secrets only by name), for the admin page. */
export const readSaved = async () => {
  await loadSettings();
  return { saved, savedSecrets: Object.keys(secrets) };
};

/**
 * Save validated values (see validateSettings). `null` clears a setting.
 * @param {{ plain: Record<string, string | null>, secrets: Record<string, string | null> }} changes
 */
export const saveSettings = async ({ plain = {}, secrets: secretChanges = {} }) => {
  if (Object.keys(plain).length > 0) await kvs.set(PLAIN_KEY, applyPlain((await kvs.get(PLAIN_KEY)) || {}, plain));
  for (const [name, value] of Object.entries(secretChanges)) {
    if (value === null) await kvs.deleteSecret(secretKey(name));
    else await kvs.setSecret(secretKey(name), value);
  }
  await loadSettings();
};
