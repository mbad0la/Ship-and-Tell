import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Text, Strong, Link, Lozenge, Inline, Stack, Heading, Spinner, SectionMessage, Button, CodeBlock } from '@forge/react';
import { invoke } from '@forge/bridge';

/**
 * Issue panel: the "receipt" for a ticket — which PR shipped it, what shipped,
 * and what the AI agents spent doing it.
 */

const formatTokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

const Usage = ({ usage }) => {
  if (!usage) return <Text>AI usage is recorded when the PR merges.</Text>;
  if (usage.commitsWithUsage === 0) return <Text>No AI usage trailers found on this ticket's commits.</Text>;
  return (
    <Stack space="space.050">
      <Inline space="space.100">
        <Text><Strong>Cost:</Strong> ${usage.cost.toFixed(2)}</Text>
        <Text><Strong>Tokens:</Strong> {formatTokens(usage.tokens)}</Text>
        {usage.turns > 0 && <Text><Strong>Agent turns:</Strong> {usage.turns}</Text>}
      </Inline>
      <Text>Models: {usage.models.join(', ') || 'unknown'}</Text>
    </Stack>
  );
};

/** Spike: show what the Teamwork Graph returns for this issue (see kg-probe.js). */
const KgProbe = () => {
  const [result, setResult] = useState(null);
  const [running, setRunning] = useState(false);
  const run = () => {
    setRunning(true);
    invoke('kgProbe')
      .then((r) => setResult(JSON.stringify(r, null, 2)))
      .catch((e) => setResult(`Error: ${e.message}`))
      .finally(() => setRunning(false));
  };
  return (
    <Stack space="space.100">
      <Button onClick={run} isDisabled={running}>{running ? 'Probing…' : 'Probe knowledge graph'}</Button>
      {result && <CodeBlock language="json" text={result} />}
    </Stack>
  );
};

const App = () => {
  const [receipt, setReceipt] = useState(undefined); // undefined = loading, null = none
  const [error, setError] = useState(null);

  useEffect(() => {
    invoke('getReceipt').then(setReceipt).catch((e) => setError(e.message));
  }, []);

  if (error) return <SectionMessage appearance="error" title="Couldn't load the receipt">{error}</SectionMessage>;
  if (receipt === undefined) return <Spinner label="Loading receipt" />;
  if (!receipt) return <Text>No branch or pull request is linked to this ticket yet.</Text>;

  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center">
        <Lozenge appearance={receipt.origin === 'emergent' ? 'new' : 'default'}>
          {receipt.origin === 'emergent' ? 'Emergent' : 'Planned'}
        </Lozenge>
        {receipt.pr ? (
          <Link href={receipt.pr.url} openNewTab>
            {`PR #${receipt.pr.number}: ${receipt.pr.title}`}
          </Link>
        ) : (
          receipt.branch && <Text>{`Branch ${receipt.branch.name} (no PR yet)`}</Text>
        )}
      </Inline>

      <Stack space="space.050">
        <Heading size="xsmall">Planned</Heading>
        <Text>{receipt.planned || 'Not planned — proposed from the pull request.'}</Text>
        <Heading size="xsmall">Shipped</Heading>
        <Text>{receipt.shipped || 'Not summarised yet.'}</Text>
        {/* TODO: highlight drift when planned and shipped diverge. */}
      </Stack>

      {receipt.product?.related?.length > 0 && (
        <Stack space="space.050">
          <Heading size="xsmall">Related requirements</Heading>
          {/* The Confluence pages Claude related this work to; they get a comment when it's accepted. */}
          {receipt.product.related.map((page) => (
            <Text key={page.id}>
              <Link href={page.url} openNewTab>{page.title}</Link>
              {page.relation ? `: ${page.relation}` : ''}
            </Text>
          ))}
        </Stack>
      )}

      <Stack space="space.050">
        <Heading size="xsmall">AI usage</Heading>
        <Usage usage={receipt.usage} />
      </Stack>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <Stack space="space.300">
      <App />
      <KgProbe />
    </Stack>
  </React.StrictMode>
);
