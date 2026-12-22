import Resolver from '@forge/resolver';
import api, { route, webTrigger } from '@forge/api';
import { config, statusNames } from '../lib/config';
import { findStartDateField } from '../lib/jira';
import { checkToken } from '../lib/github';
import { checkWorkflowStatuses } from '../lib/admin-rules';
import { settingsView, validateSettings } from '../lib/settings-rules';
import { readSaved, saveSettings } from '../lib/settings';

/**
 * Admin page (Jira settings → Apps → Ship-and-Tell): edit the app's settings, see whether the site
 * and GitHub are set up, and read the setup guide.
 *
 * Settings are read and checks run as the app (that's what the background flows use), so every
 * resolver first confirms the viewer is a Jira administrator. Jira only lists the page for admins;
 * this is the server-side check.
 */

const resolver = new Resolver();

/** Settings as the page shows them. Secret values are never returned, only whether they're set. */
resolver.define('getSettings', async () => {
  await assertJiraAdmin();
  return { settings: settingsView({ ...(await readSaved()), env: process.env }) };
});

/**
 * Save settings from the page: `{ values: { NAME: 'text' | '' } }`. An empty value clears what was
 * saved on the page (the Forge variable or default applies again). Secrets left out are unchanged.
 */
resolver.define('saveSettings', async ({ payload }) => {
  await assertJiraAdmin();
  const { plain, secrets, errors } = validateSettings(payload?.values);
  if (errors.length > 0) return { ok: false, errors };
  await saveSettings({ plain, secrets });
  // Log which settings changed, never their values.
  console.log(`Admin settings saved: ${[...Object.keys(plain), ...Object.keys(secrets)].join(', ') || 'nothing'}`);
  return { ok: true, settings: settingsView({ ...(await readSaved()), env: process.env }) };
});

/** Live checks of the site and GitHub, plus the webhook URL for the setup guide. */
resolver.define('getStatus', async () => {
  await assertJiraAdmin();

  const names = statusNames();
  const projectKey = config.projectKey();
  const checks = await Promise.all([
    check('Jira project', async () => {
      if (!projectKey) return { ok: false, detail: 'Set the Jira project key in Settings.' };
      const response = await api.asApp().requestJira(route`/rest/api/3/project/${projectKey}`);
      return response.ok ? { ok: true, detail: projectKey } : { ok: false, detail: `${projectKey}: not found (${response.status})` };
    }),
    check('Workflow statuses', async () => {
      if (!projectKey) return { ok: false, detail: 'Needs the Jira project.' };
      const response = await api.asApp().requestJira(route`/rest/api/3/project/${projectKey}/statuses`);
      if (!response.ok) return { ok: false, detail: `Could not read statuses (${response.status}).` };
      const used = (await response.json()).flatMap((type) => type.statuses.map((status) => status.name));
      const results = checkWorkflowStatuses(used, names);
      const missing = results.filter((item) => !item.present).map((item) => item.status);
      return { ok: missing.length === 0, detail: missing.length ? `Missing: ${missing.join(', ')}` : results.map((item) => item.status).join(', ') };
    }),
    check('Start date field', async () => {
      const id = await findStartDateField();
      return id ? { ok: true, detail: id } : { ok: false, detail: `No date field named "${config.startDateFieldName()}".` };
    }),
    check('GitHub token', async () => {
      if (!config.githubToken()) return { ok: false, detail: 'Set the GitHub token in Settings.' };
      await checkToken();
      return { ok: true, detail: 'Accepted by GitHub. Fine-grained tokens don\'t report their permissions, so check them against the guide.' };
    }),
    check('Webhook secret', async () => ({
      ok: Boolean(config.webhookSecret()),
      detail: config.webhookSecret() ? 'Set.' : 'Set the webhook secret in Settings.',
    })),
  ]);

  // The URL GitHub's webhooks post to. Admin-only page, and every request is signature-checked.
  const webhookUrl = await webTrigger.getUrl('github-webhook').catch(() => null);
  return { checks, webhookUrl };
});

/** Run one check; an unexpected error is shown as a failed check instead of breaking the page. */
const check = async (name, fn) => {
  try {
    return { name, ...(await fn()) };
  } catch (error) {
    return { name, ok: false, detail: error.message };
  }
};

const assertJiraAdmin = async () => {
  const response = await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
  const body = response.ok ? await response.json() : null;
  if (!body?.permissions?.ADMINISTER?.havePermission) throw new Error('Only Jira administrators can use this page.');
};

export const adminHandler = resolver.getDefinitions();
