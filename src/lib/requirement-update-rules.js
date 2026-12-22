/**
 * Pure helpers for updating product requirements from delivered work (the Rovo agent's
 * "update requirements" job). No Forge imports, so they can be unit tested.
 *
 * The flow: Ship-and-Tell comments on a requirement page whenever a PM accepts work related to it
 * (see buildRequirementComment in product-rules.js). The agent finds those comments, discusses the
 * new text with the person chatting, and only then writes it: an update creates a new page
 * version (so it can be restored from the page history), and a new page is a draft by default.
 */

// Keep what the agent writes in one call to a sensible size for a requirements page.
export const MAX_CONTENT_CHARS = 20000;
export const MAX_TITLE_CHARS = 255;
// How much of each page's current text the agent gets, to discuss changes against.
export const PAGE_TEXT_CHARS = 4000;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' };
const decode = (value = '') => value.replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (match, name) => ENTITIES[name]);
const stripTags = (value = '') => decode(value.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

const escapeHtml = (value = '') =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// The footnote every acceptance comment ends with; it's how the app's own comments are recognised.
const COMMENT_MARKER = 'Added by Ship-and-Tell when the work was accepted';
const ACCEPTED_LINE = /<strong>Accepted:<\/strong>\s*<a href="([^"]*)">([^<]+)<\/a>\s*([\s\S]*?)<\/p>/;

/**
 * Read an acceptance comment back (storage format): which ticket, its summary, and how it relates
 * to the page. Anything that isn't one of the app's acceptance comments gives null.
 * @param {string} storageHtml
 * @returns {{ issueKey: string, issueUrl: string, summary: string, relation: string|null } | null}
 */
export const parseDeliveryComment = (storageHtml = '') => {
  if (!storageHtml.includes(COMMENT_MARKER)) return null;
  const match = storageHtml.match(ACCEPTED_LINE);
  if (!match) return null;
  // Paragraphs after the "Accepted" line, minus the footnote, are the relation.
  const rest = storageHtml.slice(match.index + match[0].length);
  const relation = [...rest.matchAll(/<p>([\s\S]*?)<\/p>/g)]
    .map((p) => stripTags(p[1]))
    .filter((text) => text && !text.includes(COMMENT_MARKER))
    .join(' ');
  return { issueKey: stripTags(match[2]), issueUrl: decode(match[1]), summary: stripTags(match[3]), relation: relation || null };
};

/**
 * A requirement page with the work delivered against it, for the agent. A delivery is "new" when it
 * was accepted after the page was last edited, i.e. the page doesn't reflect it yet.
 *
 * @param {{ id: string, title: string, url: string, spaceKey: string, spaceName: string, lastUpdated?: string, text?: string }} page
 * @param {{ createdAt?: string, storage: string }[]} comments the page's footer comments
 * @param {{ since?: string }} [options] only count deliveries accepted on or after this ISO date
 */
export const toDeliveredPage = (page, comments = [], { since } = {}) => {
  const deliveries = [];
  const seen = new Set();
  for (const comment of comments) {
    const parsed = parseDeliveryComment(comment.storage);
    if (!parsed || seen.has(parsed.issueKey)) continue;
    if (since && comment.createdAt && comment.createdAt < since) continue;
    seen.add(parsed.issueKey);
    deliveries.push({
      ...parsed,
      acceptedAt: comment.createdAt || null,
      newSinceLastEdit: Boolean(page.lastUpdated && comment.createdAt && comment.createdAt > page.lastUpdated),
    });
  }
  deliveries.sort((a, b) => String(a.acceptedAt).localeCompare(String(b.acceptedAt)));
  const text = page.text || '';
  return {
    id: page.id,
    title: page.title,
    space: page.spaceName,
    spaceKey: page.spaceKey,
    url: page.url,
    lastUpdated: page.lastUpdated || null,
    newDeliveries: deliveries.filter((d) => d.newSinceLastEdit).length,
    deliveries,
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
