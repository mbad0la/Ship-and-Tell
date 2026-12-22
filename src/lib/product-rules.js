/**
 * Pure helpers for the ticket's Product view: the team's product requirements (Confluence pages)
 * going into the prompt, Claude's reply coming back, and the ticket description and Confluence
 * comment going out. No Forge imports, so they can be unit-tested.
 *
 * The description has two sections, Product first, then the source footer:
 *
 *   Product
 *     What changes for users: 1–2 sentences
 *     New behaviours: "When X, the product now Y", each tagged with a requirement or
 *                     "not covered by requirements"
 *     Related requirements: page, and how this change relates to it
 *     Risks and rollout: only when there's something to say
 *   Engineering
 *     what the code does
 *   ───
 *   From PR … · Pushed by …
 */

// Bounds on what goes into the prompt and onto the ticket.
export const LIMITS = {
  pages: 30,
  charsPerPage: 3000,
  totalChars: 40000,
  userImpactChars: 400,
  behaviours: 5,
  related: 3,
  risks: 3,
  engineering: 5,
  // Behaviours are scanned, not read: one short line each. Other lines can say a little more.
  behaviourChars: 160,
  lineChars: 240,
};

// Named entities Confluence uses in storage format (it stores typographic characters this way).
const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  rarr: '→', larr: '←', harr: '↔', mdash: '—', ndash: '–', hellip: '…', middot: '·', bull: '•', times: '×',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™',
};

/** Confluence storage format (XHTML) → plain text, keeping line breaks between blocks. */
export const htmlToText = (html = '') =>
  html
    .replace(/<ac:plain-text-body><!\[CDATA\[([\s\S]*?)\]\]><\/ac:plain-text-body>/g, '\n$1\n')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(p|h[1-6]|li|tr|div|blockquote|pre|table|ul|ol)>/gi, '\n')
    .replace(/<\/t[hd]>/gi, ' | ')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (match, entity) => {
      if (entity[0] === '#') {
        const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : match;
      }
      return ENTITIES[entity.toLowerCase()] ?? match;
    })
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');

/**
 * The pages that hold requirements: the whole space, or only a root page and everything under
 * it. Confluence lists pages with their parent id, so the subtree is worked out here.
 * @param {{ id: string, parentId?: string }[]} pages
 * @param {string} [rootId]
 */
export const selectRequirementPages = (pages, rootId) => {
  if (!rootId) return pages;
  const keep = new Set([String(rootId)]);
  // Parents can be listed after their children, so repeat until nothing new joins.
  for (let grew = true; grew; ) {
    grew = false;
    for (const page of pages) {
      if (!keep.has(String(page.id)) && keep.has(String(page.parentId))) {
        keep.add(String(page.id));
        grew = true;
      }
    }
  }
  return pages.filter((page) => keep.has(String(page.id)));
};

// --- Which spaces, and which pages first ---

/**
 * A list of requirement spaces: "TT, DESIGN:240" → [{ key: 'TT' }, { key: 'DESIGN', rootId: '240' }].
 * The optional ":<page id>" limits that space to a root page and everything under it.
 */
export const parseSpaceList = (value = '') =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const [key, rootId] = item.split(':').map((part) => part.trim());
      return rootId ? { key, rootId } : { key };
    })
    .filter(({ key }) => key);

/**
 * Per-repo spaces: "ticker-tape=TT,DESIGN:240; mbad0la/Ship-and-Tell=SAT" → Map of
 * lower-cased repo ("ticker-tape" or "owner/repo") → space list.
 */
export const parseRepoSpaces = (value = '') =>
  new Map(
    value
      .split(';')
      .map((entry) => entry.split('='))
      .filter(([repo, spaces]) => repo?.trim() && spaces?.trim())
      .map(([repo, spaces]) => [repo.trim().toLowerCase(), parseSpaceList(spaces)]),
  );

/**
 * The spaces to read for a push or PR in this repo: its own mapping ("owner/repo" first, then the
 * bare repo name), otherwise the defaults.
 */
export const spacesForRepo = ({ owner, repo }, { byRepo = new Map(), defaults = [] }) =>
  byRepo.get(`${owner}/${repo}`.toLowerCase()) || byRepo.get(String(repo).toLowerCase()) || defaults;

const STOP_WORDS = new Set(
  ('this that with from have will when then them they their there were what into also only more some such than ' +
   'should could would about after before other these those which while where your must each been being does ' +
   'make made uses used using adds added update updated change changes changed file files code test tests main ' +
   'feature branch merge pull request commit fix fixes').split(' '),
);

/** Distinct meaningful words (4+ letters, not stop words), split on non-letters so paths and camelCase count. */
export const keywords = (value = '') =>
  new Set(
    String(value)
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 4 && !STOP_WORDS.has(word) && !/^\d+$/.test(word)),
  );

/** What a push or PR is about, from the GitHub event: branch, PR title and body, commits, changed paths. */
export const changeSignals = ({ work = {}, commits = [], files = [] }) =>
  keywords([
    work.branch,
    work.title,
    work.body,
    ...commits.map((c) => c.commit?.message),
    ...files.map((f) => f.filename),
  ].filter(Boolean).join(' '));

/**
 * Order requirement pages so the prompt budget goes to the right ones: within each space, pages
 * that share more words with the change come first (a title match counts triple); then the spaces
 * take turns, so one big space can't crowd out a small one. Ties keep Confluence's order.
 * Pages with no text are dropped.
 * @param {{ id: string, title: string, text: string, spaceKey?: string }[]} pages
 * @param {Set<string>} signals From changeSignals.
 */
export const orderRequirements = (pages, signals) => {
  const score = (page) => {
    const title = keywords(page.title);
    const text = keywords(page.text);
    let total = 0;
    for (const word of signals) total += (title.has(word) ? 3 : 0) + (text.has(word) ? 1 : 0);
    return total;
  };
  // Pages without text (e.g. section pages that only list their children) would only use up a
  // space's turn, so they're left out here.
  const withText = pages.filter((page) => (page.text || '').trim());
  const bySpace = new Map();
  withText.forEach((page, index) => {
    const space = page.spaceKey || '';
    if (!bySpace.has(space)) bySpace.set(space, []);
    bySpace.get(space).push({ page, index, score: score(page) });
  });
  const queues = [...bySpace.values()].map((list) => list.sort((a, b) => b.score - a.score || a.index - b.index));
  const ordered = [];
  for (let round = 0; ordered.length < withText.length; round += 1) {
    for (const queue of queues) if (queue[round]) ordered.push(queue[round].page);
  }
  return ordered;
};

/**
 * Requirements as Claude sees them: id, title and plain text, within the size limits.
 * Pages without text (e.g. section pages that only list their children) are skipped.
 * @param {{ id: string, title: string, text: string }[]} pages
 */
export const buildRequirementsContext = (pages, limits = LIMITS) => {
  const context = [];
  let total = 0;
  for (const page of pages) {
    if (context.length >= limits.pages || total >= limits.totalChars) break;
    const text = (page.text || '').slice(0, Math.min(limits.charsPerPage, limits.totalChars - total));
    if (!text.trim()) continue;
    context.push({ id: String(page.id), title: page.title, ...(page.spaceName ? { space: page.spaceName } : {}), text });
    total += text.length;
  }
  return context;
};

/**
 * Trim a line to `max` characters. A line that's too long is cut at the last word boundary and
 * ends with "…", so the ticket never shows half a word.
 */
const clean = (value, max = LIMITS.lineChars) => {
  if (typeof value !== 'string') return '';
  const line = value.trim().replace(/\s+/g, ' ');
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')}…`;
};
const cleanList = (values, max) =>
  (Array.isArray(values) ? values : []).map((value) => clean(value)).filter(Boolean).slice(0, max);

/**
 * Validate Claude's Product view against the requirements it was given. Page ids Claude made up
 * are dropped: a behaviour that names an unknown page gets no tag rather than a wrong one.
 *
 * Each behaviour's `requirement` is the related page, `null` for "not covered by requirements",
 * or `undefined` when no requirements were available (so nothing can be said either way).
 *
 * @param {object} raw          The `product` object from the reply.
 * @param {{ id: string, title: string, url: string }[]} pages  The requirements that were sent.
 */
export const parseProduct = (raw, pages = []) => {
  const product = raw && typeof raw === 'object' ? raw : {};
  const byId = new Map(pages.map((page) => [String(page.id), page]));
  const haveRequirements = byId.size > 0;
  const ref = (id) => {
    const page = byId.get(String(id));
    return page ? { id: String(page.id), title: page.title, url: page.url, ...(page.spaceName ? { space: page.spaceName } : {}) } : null;
  };

  const behaviours = (Array.isArray(product.behaviours) ? product.behaviours : [])
    .map((item) => (typeof item === 'string' ? { text: item } : item || {}))
    .map((item) => {
      const text = clean(item.text, LIMITS.behaviourChars);
      if (!text) return null;
      if (!haveRequirements) return { text };
      if (item.requirementId === null || item.requirementId === undefined || item.requirementId === '') {
        return { text, requirement: null };
      }
      const page = ref(item.requirementId);
      return page ? { text, requirement: page } : { text };
    })
    .filter(Boolean)
    .slice(0, LIMITS.behaviours);

  const seen = new Set();
  const related = (haveRequirements && Array.isArray(product.related) ? product.related : [])
    .map((item) => ({ page: ref(item?.requirementId), relation: clean(item?.relation) }))
    .filter(({ page }) => page && !seen.has(page.id) && seen.add(page.id))
    .map(({ page, relation }) => ({ ...page, relation }))
    .slice(0, LIMITS.related);

  // With requirements from more than one space, the ticket names the space next to each page.
  const spaceCount = new Set(pages.map((page) => page.spaceName).filter(Boolean)).size;
  return {
    userImpact: clean(product.userImpact, LIMITS.userImpactChars),
    behaviours,
    related,
    risks: cleanList(product.risks, LIMITS.risks),
    ...(spaceCount > 1 ? { labelSpaces: true } : {}),
  };
};

/** The Engineering section: a list of short lines. Accepts the older single-string description. */
export const parseEngineering = (raw) => {
  const lines = typeof raw === 'string' ? raw.split('\n').map((line) => line.replace(/^\s*[-*•]\s*/, '')) : raw;
  return cleanList(lines, LIMITS.engineering);
};

/** Product and Engineering as plain text: for the receipt, comments, and the next prompt. */
export const describeAsText = (product, engineering = []) => {
  const lines = [];
  if (product?.userImpact) lines.push(product.userImpact);
  for (const b of product?.behaviours || []) lines.push(`- ${b.text}`);
  return [...lines, ...engineering.map((line) => `- ${line}`)].join('\n');
};

// --- Atlassian Document Format (Jira descriptions) ---

const text = (value, marks) => ({ type: 'text', text: value, ...(marks ? { marks } : {}) });
const strong = (value) => text(value, [{ type: 'strong' }]);
const link = (value, href) => text(value, [{ type: 'link', attrs: { href } }]);
const paragraph = (...content) => ({ type: 'paragraph', content });
const heading = (value) => ({ type: 'heading', attrs: { level: 3 }, content: [text(value)] });
const bullets = (items) => ({ type: 'bulletList', content: items.map((content) => ({ type: 'listItem', content: [paragraph(...content)] })) });

/** Split a line into text and link nodes, so URLs in the footer are clickable. */
const linkify = (line) =>
  line
    .split(/(https?:\/\/\S+)/)
    .filter(Boolean)
    .map((part) => (/^https?:\/\//.test(part) ? link(part, part) : text(part)));

/** " (Design)" after a page title, when the ticket draws on several spaces. */
const spaceSuffix = (page, labelSpaces) => (labelSpaces && page.space ? [text(` (${page.space})`)] : []);

const behaviourTag = (requirement, labelSpaces) => {
  if (requirement === undefined) return [];
  if (requirement === null) return [text(' → '), strong('not covered by requirements')];
  return [
    text(' → '),
    text(requirement.title, [{ type: 'em' }, { type: 'link', attrs: { href: requirement.url } }]),
    ...spaceSuffix(requirement, labelSpaces),
  ];
};

/**
 * The whole ticket description as an ADF document. Sections with nothing to say are left out;
 * the Product heading only appears when there's at least a user impact or a behaviour.
 * @param {{ product?: object, engineering?: string[], footer?: string }} parts
 */
export const buildDescriptionDoc = ({ product, engineering = [], footer = '' }) => {
  const content = [];
  const p = product || {};
  const hasProduct = Boolean(p.userImpact || p.behaviours?.length);

  if (hasProduct) {
    content.push(heading('Product'));
    if (p.userImpact) content.push(paragraph(strong('What changes for users: '), text(p.userImpact)));
    if (p.behaviours?.length) {
      content.push(paragraph(strong('New behaviours')));
      content.push(bullets(p.behaviours.map((b) => [text(b.text), ...behaviourTag(b.requirement, p.labelSpaces)])));
    }
    if (p.related?.length) {
      content.push(paragraph(strong('Related requirements')));
      content.push(bullets(p.related.map((r) => [link(r.title, r.url), ...spaceSuffix(r, p.labelSpaces), ...(r.relation ? [text(`: ${r.relation}`)] : [])])));
    }
    if (p.risks?.length) {
      content.push(paragraph(strong('Risks and rollout')));
      content.push(bullets(p.risks.map((risk) => [text(risk)])));
    }
  }

  if (engineering.length) {
    if (hasProduct) content.push(heading('Engineering'));
    content.push(bullets(engineering.map((line) => [text(line)])));
  }

  const footerLines = footer.split('\n').filter((line) => line.trim());
  if (footerLines.length) {
    if (content.length) content.push({ type: 'rule' });
    for (const line of footerLines) content.push(paragraph(...linkify(line)));
  }

  return { type: 'doc', version: 1, content: content.length ? content : [paragraph(text(' '))] };
};

// --- Write-back to Confluence ---

const escapeHtml = (value = '') =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The Jira ticket's URL, on the same site as the Confluence page. */
export const jiraIssueUrl = (pageUrl, issueKey) => `${new URL(pageUrl).origin}/browse/${issueKey}`;

/**
 * The comment left on a requirements page when a PM accepts work related to it (storage format).
 * @param {{ issueKey: string, issueUrl: string, summary: string, relation?: string }} args
 */
export const buildRequirementComment = ({ issueKey, issueUrl, summary, relation }) =>
  `<p><strong>Accepted:</strong> <a href="${escapeHtml(issueUrl)}">${escapeHtml(issueKey)}</a> ${escapeHtml(summary || '')}</p>` +
  (relation ? `<p>${escapeHtml(relation)}</p>` : '') +
  '<p><em>Added by Ship-and-Tell when the work was accepted.</em></p>';

/** Related pages that haven't had an "Accepted" comment for this branch yet. */
export const pagesToComment = (related = [], alreadyCommented = []) =>
  related.filter((page) => !alreadyCommented.includes(page.id));
