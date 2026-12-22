/**
 * The app's settings: what can be set on the admin page, how values are checked, and how they're
 * shown. Pure (no Forge imports), so it can be unit-tested; see settings.js for storage.
 *
 * Every setting can come from three places, highest first:
 *   1. the admin page (saved in the app's storage),
 *   2. a Forge variable of the same name (`forge variables set …`),
 *   3. the default in config.js.
 * Secrets are write-only: the page can replace or clear them but never reads them back.
 */

/**
 * @typedef {object} SettingDef
 * @property {string} name       Same name as the Forge variable it overrides.
 * @property {string} label
 * @property {string} group      Section on the admin page.
 * @property {string} help       One line under the field.
 * @property {boolean} [secret]  Stored encrypted; never returned to the page.
 * @property {string[]} [options] Allowed values.
 * @property {string} [placeholder] The default, shown greyed out.
 */

/** @type {SettingDef[]} */
export const SETTINGS = [
  { name: 'JIRA_PROJECT_KEY', group: 'Jira', label: 'Jira project key', help: 'The project tickets are created in, e.g. SHIP.' },
  { name: 'ISSUE_TYPE', group: 'Jira', label: 'Issue type for new tickets', help: 'Must exist in the project.', placeholder: 'Task' },
  { name: 'IN_PROGRESS_STATUS', group: 'Workflow', label: 'In progress status', help: 'Where a branch\'s ticket goes on its first push.', placeholder: 'In Progress' },
  { name: 'PROPOSED_STATUS', group: 'Workflow', label: 'Proposed status', help: 'Ready for a PM: CI is green and no changes are requested.', placeholder: 'Proposed' },
  { name: 'BLOCKED_STATUS', group: 'Workflow', label: 'Blocked status', help: 'CI failed or a reviewer requested changes.', placeholder: 'Blocked' },
  { name: 'ACCEPTED_STATUSES', group: 'Workflow', label: 'Accepted statuses', help: 'Comma-separated. Moving a ticket here merges its PR.', placeholder: 'Accepted' },
  { name: 'REJECTED_STATUS', group: 'Workflow', label: 'Rejected status', help: 'Moving a ticket here closes its PR.', placeholder: 'Rejected' },
  { name: 'START_DATE_FIELD_NAME', group: 'Workflow', label: 'Start date field', help: 'Date field set to the PR\'s creation date.', placeholder: 'Start date' },
  { name: 'GITHUB_TOKEN', group: 'GitHub', label: 'GitHub token', help: 'Fine-grained token: Actions read; Commit statuses, Contents and Pull requests read and write.', secret: true },
  { name: 'GITHUB_WEBHOOK_SECRET', group: 'GitHub', label: 'Webhook secret', help: 'The same secret as in each repo\'s webhook settings.', secret: true },
  { name: 'MERGE_METHOD', group: 'GitHub', label: 'Merge method', help: 'How an accepted PR is merged.', options: ['merge', 'squash', 'rebase'], placeholder: 'merge' },
  { name: 'IGNORED_BRANCH_PREFIXES', group: 'GitHub', label: 'Ignored branch prefixes', help: 'Comma-separated. These branches never get a ticket.', placeholder: 'dependabot/,renovate/' },
  { name: 'CONFLUENCE_SPACE_KEYS', group: 'Requirements', label: 'Default requirement spaces', help: 'Comma-separated Confluence space keys; KEY:<page id> limits a space to that page and its children. Added after the team\'s spaces from the Teamwork Graph.' },
  { name: 'REQUIREMENTS_BY_REPO', group: 'Requirements', label: 'Requirement spaces per repo', help: 'e.g. "ticker-tape=TT,DESIGN:240; owner/repo=SAT". Overrides the defaults for those repos.' },
  { name: 'DOWNSTREAM_REPOS', group: 'Downstream tests', label: 'Downstream repos', help: 'Who must test a change before it\'s accepted, e.g. "Ship-and-Tell=ship-and-tell-playground,ticker-tape; api=web". Each gets a test ticket that blocks the shipped one.' },
  { name: 'LLM_MODEL', group: 'Drafting', label: 'Drafting model', help: 'Forge LLMs model id used to draft tickets.', placeholder: 'claude-sonnet-5-5' },
];

const byName = new Map(SETTINGS.map((def) => [def.name, def]));
export const SECRET_NAMES = SETTINGS.filter((def) => def.secret).map((def) => def.name);

const present = (value) => value !== undefined && value !== null && String(value).trim() !== '';

/**
 * Check a save from the admin page. Unknown names are rejected; values are trimmed; an empty value
 * clears the saved setting (falling back to the Forge variable or default).
 *
 * @param {Record<string, unknown>} values
 * @returns {{ plain: Record<string, string | null>, secrets: Record<string, string | null>, errors: string[] }}
 *   `null` means "clear".
 */
export const validateSettings = (values = {}) => {
  const plain = {};
  const secrets = {};
  const errors = [];
  for (const [name, raw] of Object.entries(values || {})) {
    const def = byName.get(name);
    if (!def) {
      errors.push(`Unknown setting ${name}`);
      continue;
    }
    if (raw !== null && raw !== undefined && typeof raw !== 'string') {
      errors.push(`${def.label} must be text`);
      continue;
    }
    const value = present(raw) ? raw.trim() : null;
    if (value && value.length > 2000) errors.push(`${def.label} is too long`);
    else if (value && def.options && !def.options.includes(value)) errors.push(`${def.label} must be one of ${def.options.join(', ')}`);
    else if (value && name === 'JIRA_PROJECT_KEY' && !/^[A-Z][A-Z0-9_]+$/.test(value)) errors.push('Jira project key must be capital letters, e.g. SHIP');
    else (def.secret ? secrets : plain)[name] = value;
  }
  return { plain, secrets, errors };
};

/** Saved values with a cleared setting (null) removed. */
export const applyPlain = (stored = {}, plain = {}) => {
  const next = { ...(stored || {}) };
  for (const [name, value] of Object.entries(plain)) {
    if (value === null) delete next[name];
    else next[name] = value;
  }
  return next;
};

/** The effective value: saved on the admin page, else the Forge variable. (Defaults live in config.js.) */
export const effectiveValue = (saved = {}, env = {}, name) => (present(saved?.[name]) ? saved[name] : env?.[name]);

/**
 * What the admin page shows for each setting. Secret values never leave the server.
 *
 * @param {{ saved: Record<string, string>, savedSecrets: string[], env: Record<string, string | undefined> }} args
 *   `savedSecrets` names the secrets that are set in storage.
 */
export const settingsView = ({ saved = {}, savedSecrets = [], env = {} }) =>
  SETTINGS.map((def) => {
    const inApp = def.secret ? savedSecrets.includes(def.name) : present(saved[def.name]);
    const inVariable = present(env[def.name]);
    const source = inApp ? 'app' : inVariable ? 'variable' : def.placeholder ? 'default' : 'unset';
    return {
      name: def.name,
      label: def.label,
      group: def.group,
      help: def.help,
      secret: Boolean(def.secret),
      options: def.options || null,
      placeholder: def.placeholder || '',
      // Only plain values saved on the page are editable text; variables are shown read-only.
      value: def.secret ? '' : inApp ? saved[def.name] : '',
      variableValue: def.secret ? null : inVariable ? env[def.name] : null,
      source,
    };
  });
