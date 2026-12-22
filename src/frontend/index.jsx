import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Text, Link, Lozenge, Inline, Stack, Heading, Spinner, SectionMessage } from '@forge/react';
import { invoke } from '@forge/bridge';

/**
 * Issue panel: the "receipt" for a ticket — where the work came from, which PR shipped it, what
 * shipped, and the product requirements it relates to.
 */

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
          {/* The Confluence pages Claude related this work to; the Rovo agent uses them to update requirements. */}
          {receipt.product.related.map((page) => (
            <Text key={page.id}>
              <Link href={page.url} openNewTab>{page.title}</Link>
              {page.relation ? `: ${page.relation}` : ''}
            </Text>
          ))}
        </Stack>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
