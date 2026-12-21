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
  lineChars: 300,
};

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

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
    context.push({ id: String(page.id), title: page.title, text });
    total += text.length;
  }
  return context;
};

const clean = (value, max = LIMITS.lineChars) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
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
    return page ? { id: String(page.id), title: page.title, url: page.url } : null;
  };

  const behaviours = (Array.isArray(product.behaviours) ? product.behaviours : [])
    .map((item) => (typeof item === 'string' ? { text: item } : item || {}))
    .map((item) => {
      const text = clean(item.text);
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

  return {
    userImpact: clean(product.userImpact, LIMITS.userImpactChars),
    behaviours,
    related,
    risks: cleanList(product.risks, LIMITS.risks),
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

const behaviourTag = (requirement) => {
  if (requirement === undefined) return [];
  if (requirement === null) return [text(' → '), strong('not covered by requirements')];
  return [text(' → '), text(requirement.title, [{ type: 'em' }, { type: 'link', attrs: { href: requirement.url } }])];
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
      content.push(bullets(p.behaviours.map((b) => [text(b.text), ...behaviourTag(b.requirement)])));
    }
    if (p.related?.length) {
      content.push(paragraph(strong('Related requirements')));
      content.push(bullets(p.related.map((r) => [link(r.title, r.url), ...(r.relation ? [text(`: ${r.relation}`)] : [])])));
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
