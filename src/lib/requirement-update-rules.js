/**
 * Pure helpers for updating product requirements from delivered work (the Rovo agent's
 * "update requirements" job). No Forge imports, so they can be unit tested.
 *
 * The flow: every ticket's receipt names the requirement pages the work relates to, and how. The
 * agent groups the accepted tickets by page, discusses the new text with the person chatting, and
 * only then writes it: an update creates a new page version (so it can be restored from the page
 * history), and a new page is a draft by default. Nothing is written to Confluence on acceptance.
 */

// Keep what the agent writes in one call to a sensible size for a requirements page.
export const MAX_CONTENT_CHARS = 20000;
export const MAX_TITLE_CHARS = 255;
// How much of each page's current text the agent gets, to discuss changes against.
export const PAGE_TEXT_CHARS = 4000;

const escapeHtml = (value = '') =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * When a ticket was accepted: the latest "accepted" event in its receipt's review history, else
 * when Jira last moved it into its status category (tickets accepted before the history existed).
 * @param {{ history?: { type: string, at?: string }[] } | null} receipt
 * @param {string} [statusChangedAt] the issue's statuscategorychangedate
 */
export const acceptedAt = (receipt, statusChangedAt) => {
  const events = (receipt?.history || []).filter((event) => event.type === 'accepted' && event.at);
  const at = events.length ? events[events.length - 1].at : statusChangedAt;
  if (!at) return null;
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/**
 * Accepted tickets grouped by the requirement pages their receipts relate them to.
 * @param {{ key: string, summary: string, acceptedAt: string|null, related: { id: string, title: string, url?: string, relation?: string }[] }[]} tickets
 * @param {{ since?: string }} [options] only tickets accepted on or after this ISO date
 * @returns {Map<string, { id: string, title: string, url: string|null, deliveries: { issueKey: string, summary: string, relation: string|null, acceptedAt: string|null }[] }>}
 */
export const deliveriesByPage = (tickets = [], { since } = {}) => {
  const pages = new Map();
  for (const ticket of tickets) {
    if (since && (!ticket.acceptedAt || ticket.acceptedAt < since)) continue;
    for (const page of ticket.related || []) {
      if (!page?.id) continue;
      const id = String(page.id);
      if (!pages.has(id)) pages.set(id, { id, title: page.title, url: page.url || null, deliveries: [] });
      const entry = pages.get(id);
      if (entry.deliveries.some((d) => d.issueKey === ticket.key)) continue;
      entry.deliveries.push({ issueKey: ticket.key, summary: ticket.summary, relation: page.relation || null, acceptedAt: ticket.acceptedAt });
    }
  }
  for (const entry of pages.values()) {
    entry.deliveries.sort((a, b) => String(a.acceptedAt).localeCompare(String(b.acceptedAt)));
  }
  return pages;
};

/**
 * Accepted work no requirement page describes: each ticket's new behaviours that its receipt tagged
 * "not covered by requirements", with what changes for users. The agent groups these into themes
 * and proposes an addition to an existing page or a new page for each.
 *
 * A behaviour's requirement is a page, null (not covered), or missing (no requirements were
 * configured when the ticket was written); only null counts as uncovered.
 *
 * @param {{ key: string, summary: string, acceptedAt: string|null, userImpact?: string|null, behaviours?: { text: string, requirement?: object|null }[] }[]} tickets
 * @param {{ since?: string }} [options] only tickets accepted on or after this ISO date
 */
export const uncoveredWork = (tickets = [], { since } = {}) =>
  tickets
    .filter((ticket) => !since || (ticket.acceptedAt && ticket.acceptedAt >= since))
    .map((ticket) => ({
      issueKey: ticket.key,
      summary: ticket.summary,
      userImpact: ticket.userImpact || null,
      acceptedAt: ticket.acceptedAt,
      behaviours: (ticket.behaviours || []).filter((b) => b && b.requirement === null && b.text).map((b) => b.text),
    }))
    .filter((ticket) => ticket.behaviours.length > 0)
    .sort((a, b) => String(a.acceptedAt).localeCompare(String(b.acceptedAt)));

/**
 * A requirement page with the work delivered against it, for the agent. A delivery is "new" when it
 * was accepted after the page was last edited, i.e. the page doesn't reflect it yet.
 *
 * @param {{ id: string, title: string, url: string, spaceKey: string, spaceName: string, lastUpdated?: string, text?: string }} page the page as it is now
 * @param {{ issueKey: string, summary: string, relation: string|null, acceptedAt: string|null }[]} deliveries
 */
export const toDeliveredPage = (page, deliveries = []) => {
  const marked = deliveries.map((d) => ({
    ...d,
    newSinceLastEdit: Boolean(page.lastUpdated && d.acceptedAt && d.acceptedAt > page.lastUpdated),
  }));
  const text = page.text || '';
  return {
    id: page.id,
    title: page.title,
    space: page.spaceName,
    spaceKey: page.spaceKey,
    url: page.url,
    lastUpdated: page.lastUpdated || null,
    newDeliveries: marked.filter((d) => d.newSinceLastEdit).length,
    deliveries: marked,
    currentText: text.length > PAGE_TEXT_CHARS ? `${text.slice(0, PAGE_TEXT_CHARS)}…` : text,
  };
};

/**
 * Pages with at least one delivery, the ones the page doesn't reflect yet first.
 * @param {ReturnType<typeof toDeliveredPage>[]} pages
 */
export const rankDeliveredPages = (pages) =>
  pages
    .filter((page) => page.deliveries.length > 0)
    .sort((a, b) => b.newDeliveries - a.newDeliveries || b.deliveries.length - a.deliveries.length);

// Inline markdown: links, bold, italics and code, applied to already-escaped text.
const inline = (text) =>
  escapeHtml(text)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (match, label, url) => `<a href="${url}">${label}</a>`)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');

/**
 * The text the agent and the user agreed on, as Confluence storage format. Rovo agents write
 * markdown, so this understands the parts a requirements page needs: headings, bullet and
 * numbered lists, paragraphs, bold, italics, code and links. Everything else is escaped text.
 * @param {string} markdown
 */
export const markdownToStorage = (markdown = '') => {
  const out = [];
  let list = null; // 'ul' | 'ol'
  let paragraph = [];
  const flushParagraph = () => {
    if (paragraph.length) out.push(`<p>${inline(paragraph.join(' '))}</p>`);
    paragraph = [];
  };
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };

  for (const raw of String(markdown).replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    const bullet = line.match(/^[-*+]\s+(.*)$/);
    const numbered = line.match(/^\d+[.)]\s+(.*)$/);
    if (!line) {
      flushParagraph();
      closeList();
    } else if (heading) {
      flushParagraph();
      closeList();
      out.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`);
    } else if (bullet || numbered) {
      flushParagraph();
      const type = bullet ? 'ul' : 'ol';
      if (list !== type) {
        closeList();
        out.push(`<${type}>`);
        list = type;
      }
      out.push(`<li>${inline((bullet || numbered)[1])}</li>`);
    } else {
      closeList();
      paragraph.push(line);
    }
  }
  flushParagraph();
  closeList();
  return out.join('');
};

/** Ticket keys the change is based on, cleaned up: "SHIP-1, ship-2" → ['SHIP-1', 'SHIP-2']. */
export const parseIssueKeys = (value) =>
  [...new Set(String(value || '').toUpperCase().match(/[A-Z][A-Z0-9_]+-\d+/g) || [])];

/** The page version message, so the page history says where the change came from. */
export const versionMessage = (issueKeys = []) =>
  issueKeys.length
    ? `Updated with Ship-and-Tell from delivered work: ${issueKeys.join(', ')}`
    : 'Updated with Ship-and-Tell from delivered work';

/**
 * The page body after an update. "append" keeps everything on the page (tables, macros and all)
 * and adds the new text at the end; "replace" swaps the body for the new text, which loses any
 * formatting markdown can't express, so the agent only uses it when the user asks to rewrite.
 */
export const updatedBody = (currentStorage = '', newStorage, mode = 'append') =>
  mode === 'replace' ? newStorage : `${currentStorage}${newStorage}`;

/**
 * Check an update or create request before anything is written. Returns an error message for the
 * agent to relay, or null when it's fine.
 * @param {{ content?: string, title?: string, mode?: string, needsTitle?: boolean }} request
 */
export const validateWrite = ({ content, title, mode, needsTitle = false }) => {
  if (!content || !String(content).trim()) return 'There is no content to write. Agree the text with the user first.';
  if (String(content).length > MAX_CONTENT_CHARS) return `The content is too long (over ${MAX_CONTENT_CHARS} characters). Split it up or shorten it.`;
  if (mode && !['append', 'replace'].includes(mode)) return 'The mode must be "append" or "replace".';
  if (needsTitle && !String(title || '').trim()) return 'A new page needs a title.';
  if (title && String(title).length > MAX_TITLE_CHARS) return `The title is too long (over ${MAX_TITLE_CHARS} characters).`;
  return null;
};

/** A Confluence error status, as something the agent can tell the user. */
export const writeErrorMessage = (status, action = 'update the page') => {
  if (status === 401 || status === 403) return `You don't have permission to ${action} in Confluence.`;
  if (status === 404) return 'That page or space was not found, or you cannot see it.';
  if (status === 409) return 'The page changed while we were editing it. Fetch it again and retry.';
  if (status === 400) return `Confluence rejected the content. Simplify the formatting and try again.`;
  return `Could not ${action} in Confluence (${status}).`;
};
