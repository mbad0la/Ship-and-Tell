import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, Code, Heading, Inline, Label, Link, List, ListItem, Lozenge, SectionMessage, Select, Spinner, Stack,
  Strong, Tab, TabList, TabPanel, Tabs, Text, Textfield,
} from '@forge/react';
import { invoke } from '@forge/bridge';

/**
 * Admin page (Jira settings → Apps → Ship-and-Tell). Three tabs:
 *   Settings     edit what the app uses; saved in the app's storage and taking priority over
 *                Forge variables. Secrets are write-only.
 *   Status       live checks of the Jira project, workflow, GitHub token and webhook secret.
 *   Setup guide  what has to be set up outside the app, in order.
 */

const SOURCE_LABEL = {
  app: { text: 'Saved here', appearance: 'success' },
  variable: { text: 'Forge variable', appearance: 'inprogress' },
  default: { text: 'Default', appearance: 'default' },
  unset: { text: 'Not set', appearance: 'removed' },
};

const groupsOf = (settings) => [...new Set(settings.map((item) => item.group))];

/** One setting: a text field (or a select), what currently applies, and its help line. */
const SettingField = ({ item, value, onChange }) => {
  const source = SOURCE_LABEL[item.source];
  const current = item.secret
    ? (item.source === 'unset' ? 'Not set' : 'Set (hidden). Type a new value to replace it.')
    : item.source === 'variable' ? `Forge variable: ${item.variableValue}` : item.source === 'default' ? `Default: ${item.placeholder}` : null;
  return (
    <Stack space="space.050">
      <Inline space="space.100" alignBlock="center">
        <Label labelFor={item.name}>{item.label}</Label>
        <Lozenge appearance={source.appearance}>{source.text}</Lozenge>
      </Inline>
      {item.options ? (
        <Select
          inputId={item.name}
          isClearable
          placeholder={item.placeholder || 'Choose…'}
          value={value ? { label: value, value } : null}
          options={item.options.map((option) => ({ label: option, value: option }))}
          onChange={(option) => onChange(option?.value ?? '')}
        />
      ) : (
        <Textfield
          id={item.name}
          name={item.name}
          type={item.secret ? 'password' : 'text'}
          placeholder={item.secret ? '••••••••' : item.placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      <Text size="small">{item.help}{current ? ` ${current}` : ''}</Text>
    </Stack>
  );
};

const SettingsTab = () => {
  const [settings, setSettings] = useState(null);
  const [draft, setDraft] = useState({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null);

  const load = (fresh) => {
    setSettings(fresh);
    // Plain fields start with what's saved here; secrets always start empty (write-only).
    setDraft(Object.fromEntries(fresh.map((item) => [item.name, item.secret ? '' : item.value])));
  };

  useEffect(() => {
    invoke('getSettings').then((result) => load(result.settings)).catch((error) => setMessage({ ok: false, text: error.message }));
  }, []);

  const save = async () => {
    setSaving(true);
    setMessage(null);
    // Send changed plain fields, and secrets only when something was typed (empty = keep).
    const values = {};
    for (const item of settings) {
      const next = draft[item.name] ?? '';
      if (item.secret ? next !== '' : next !== (item.value || '')) values[item.name] = next;
    }
    try {
      const result = await invoke('saveSettings', { values });
      if (result.ok) {
        load(result.settings);
        setMessage({ ok: true, text: Object.keys(values).length ? 'Saved. New events use these settings straight away.' : 'Nothing changed.' });
      } else {
        setMessage({ ok: false, text: result.errors.join(' ') });
      }
    } catch (error) {
      setMessage({ ok: false, text: error.message });
    }
    setSaving(false);
  };

  if (!settings) return message ? <SectionMessage appearance="error"><Text>{message.text}</Text></SectionMessage> : <Spinner />;
  return (
    <Stack space="space.300">
      <Text>
        Values saved here take priority over Forge variables. Leave a field empty to use the Forge variable or
        default. Secrets are never shown: type a new value to replace one.
      </Text>
      {groupsOf(settings).map((group) => (
        <Stack key={group} space="space.200">
          <Heading size="small">{group}</Heading>
          {settings.filter((item) => item.group === group).map((item) => (
            <SettingField key={item.name} item={item} value={draft[item.name] ?? ''} onChange={(value) => setDraft({ ...draft, [item.name]: value })} />
          ))}
        </Stack>
      ))}
      {message && (
        <SectionMessage appearance={message.ok ? 'success' : 'error'}>
          <Text>{message.text}</Text>
        </SectionMessage>
      )}
      <Box>
        <Button appearance="primary" onClick={save} isDisabled={saving}>{saving ? 'Saving…' : 'Save settings'}</Button>
      </Box>
    </Stack>
  );
};

const StatusTab = () => {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const refresh = () => {
    setStatus(null);
    invoke('getStatus').then(setStatus).catch((err) => setError(err.message));
  };
  useEffect(refresh, []);

  if (error) return <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>;
  if (!status) return <Spinner />;
  return (
    <Stack space="space.200">
      {status.checks.map((item) => (
        <Inline key={item.name} space="space.100" alignBlock="center">
          <Lozenge appearance={item.ok ? 'success' : 'removed'}>{item.ok ? 'OK' : 'Fix'}</Lozenge>
          <Text><Strong>{item.name}:</Strong> {item.detail}</Text>
        </Inline>
      ))}
      <Stack space="space.050">
        <Text><Strong>GitHub webhook URL</Strong> (paste into each repo's webhook settings):</Text>
        {status.webhookUrl ? <Code>{status.webhookUrl}</Code> : <Text>Not available: run "forge webtrigger" from the app's folder.</Text>}
      </Stack>
      <Box><Button onClick={refresh}>Check again</Button></Box>
    </Stack>
  );
};

const GuideTab = () => (
  <Stack space="space.300">
    <Text>Set these up once per site. The Status tab checks each step it can.</Text>

    <Stack space="space.100">
      <Heading size="small">1. Jira project and workflow</Heading>
      <List type="ordered">
        <ListItem><Text>A company-managed project (e.g. SHIP) with the statuses In Progress, Blocked, Proposed, Accepted and Rejected. Set its key under Settings → Jira.</Text></ListItem>
        <ListItem><Text>Transitions: In Progress → Proposed → Accepted / Rejected, plus In Progress → Blocked, Proposed → Blocked and Blocked → Proposed. Accepted is final.</Text></ListItem>
        <ListItem><Text>On Proposed → Accepted and Proposed → Rejected: restrict to your PM role ("User is in project role") and add the rule "Not the developer (Ship-and-Tell)" so nobody approves their own work. Jira and site admins are exempt.</Text></ListItem>
        <ListItem><Text>On the same two transitions, add the validator "Downstream tests done (Ship-and-Tell)". With Settings → Downstream repos set, raising a PR creates a test ticket for each dependent repo that blocks the shipped ticket; Accepted is refused until they're done.</Text></ListItem>
        <ListItem><Text>Board columns: In Progress | Blocked | Proposed | Accepted | Rejected. A "Start date" date field on the screens shows when the PR was raised.</Text></ListItem>
      </List>
    </Stack>

    <Stack space="space.100">
      <Heading size="small">2. GitHub token</Heading>
      <List type="ordered">
        <ListItem><Text>GitHub → Settings → Developer settings → Fine-grained tokens → Generate. Repository access: only the repos to gate.</Text></ListItem>
        <ListItem><Text>Permissions: Actions read; Commit statuses, Contents and Pull requests read and write. Pick an expiry past your demo or release date.</Text></ListItem>
        <ListItem><Text>Paste it under Settings → GitHub token.</Text></ListItem>
      </List>
    </Stack>

    <Stack space="space.100">
      <Heading size="small">3. GitHub webhooks (each repo)</Heading>
      <List type="ordered">
        <ListItem><Text>Repo → Settings → Webhooks → Add webhook. Payload URL: the URL on the Status tab. Content type: application/json.</Text></ListItem>
        <ListItem><Text>Secret: any long random string; save the same value under Settings → Webhook secret.</Text></ListItem>
        <ListItem><Text>Events: Pushes, Pull requests, Pull request reviews, Statuses, and Workflow runs (or Check suites).</Text></ListItem>
        <ListItem><Text>Optional: branch protection on main requiring the "review/approval" check (needs a paid plan for private repos).</Text></ListItem>
      </List>
    </Stack>

    <Stack space="space.100">
      <Heading size="small">4. Requirements and the Teamwork Graph (optional)</Heading>
      <List type="ordered">
        <ListItem><Text>Write the team's product requirements as Confluence pages, and connect the app to Confluence on this site.</Text></ListItem>
        <ListItem><Text>Link an Atlassian team to the Jira project and to its Confluence space (Teams → the team → add both). Drafting then reads that team's spaces, and new tickets are assigned to the member who owns or edits the related pages.</Text></ListItem>
        <ListItem><Text>An org admin grants the app's Teamwork Graph permissions: admin.atlassian.com → Connected apps → Ship-and-Tell.</Text></ListItem>
        <ListItem><Text>Pushers are matched by email, so GitHub and Atlassian emails should be the same. Extra spaces can be added under Settings → Requirements.</Text></ListItem>
      </List>
    </Stack>

    <Text>
      Full details: <Link href="https://github.com/mbad0la/Ship-and-Tell#setup" openNewTab>the README's setup section</Link>.
    </Text>
  </Stack>
);

const App = () => (
  <Stack space="space.200">
    <Heading size="large">Ship-and-Tell</Heading>
    <Tabs id="ship-and-tell-admin">
      <TabList>
        <Tab>Settings</Tab>
        <Tab>Status</Tab>
        <Tab>Setup guide</Tab>
      </TabList>
      <TabPanel><Box paddingBlock="space.200"><SettingsTab /></Box></TabPanel>
      <TabPanel><Box paddingBlock="space.200"><StatusTab /></Box></TabPanel>
      <TabPanel><Box paddingBlock="space.200"><GuideTab /></Box></TabPanel>
    </Tabs>
  </Stack>
);

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
