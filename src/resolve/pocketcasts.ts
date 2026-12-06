import { followRedirects, getText, parsePageMeta, type Http } from './http.js';
import { findShows, resolveByTitles } from './common.js';
import { ResolveError, type Resolved } from './types.js';

export function isPocketCastsUrl(u: URL): boolean {
  return /(^|\.)pca\.st$|(^|\.)pocketcasts\.com$/.test(u.hostname);
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const SLUG_URL = new RegExp(`/podcasts?/([a-z0-9-]+)/(${UUID})(?:/([a-z0-9-]+)/(${UUID}))?`, 'i');

const unslug = (s: string) => s.replace(/-+/g, ' ').trim();

/**
 * Pocket Casts URLs carry readable slugs: /podcast/<show-slug>/<uuid>/<episode-slug>/<uuid>.
 * Share links (pca.st/...) redirect to one of these.
 */
export function parsePocketCastsPath(u: URL): { showSlug?: string; episodeSlug?: string } {
  const m = SLUG_URL.exec(u.pathname);
  if (!m) return {};
  return { showSlug: m[1] ? unslug(m[1]) : undefined, episodeSlug: m[3] ? unslug(m[3]) : undefined };
}

export async function resolvePocketCasts(http: Http, input: URL): Promise<Resolved> {
  const chain = await followRedirects(http, input.toString());
  // Use the last URL in the redirect chain that has slugs (some hops go via tracking/app URLs).
  let finalUrl = new URL(chain[chain.length - 1]!);
  let slugs: ReturnType<typeof parsePocketCastsPath> = {};
  for (const href of [...chain].reverse()) {
    const p = parsePocketCastsPath(new URL(href));
    if (p.showSlug) {
      slugs = p;
      finalUrl = new URL(href);
      break;
    }
  }

  // The page itself may be readable (og: tags, RSS link) — but Pocket Casts sometimes blocks
  // non-browser clients, so it is an optional enhancement over the URL slugs.
  let showTitle = slugs.showSlug;
  let episodeTitle = slugs.episodeSlug;
  let feedUrl: string | undefined;
  const page = await getText(http, finalUrl.toString(), { accept: 'text/html' }).catch(() => undefined);
  if (page?.status === 200) {
    const meta = parsePageMeta(page.text, page.url);
    feedUrl = meta.rssLinks[0];
    const og = meta.meta.get('og:title');
    if (og && !showTitle) showTitle = og;
    else if (og && slugs.episodeSlug && !episodeTitle) episodeTitle = og;
  }

  if (!showTitle) {
    throw new ResolveError(
      'not_found',
      "Couldn't work out which podcast this Pocket Casts link points to (the page wasn't readable and the link has no show name).",
      'In Pocket Casts, share the episode as a pocketcasts.com web link, or share the same episode from Apple Podcasts.',
    );
  }

  const pageUrl = finalUrl.toString();
  if (!episodeTitle) {
    if (feedUrl) return { kind: 'show', source: 'pocketcasts', pageUrl, showTitle, feedUrl, notes: [] };
    const shows = await findShows(http, showTitle);
    const best = shows[0];
    if (!best || best.score < 0.85) {
      throw new ResolveError('not_found', `Couldn't find "${showTitle}" in Apple's podcast directory.`, 'Try list_episodes with the show name.');
    }
    return { kind: 'show', source: 'pocketcasts', pageUrl, showTitle: best.collectionName, feedUrl: best.feedUrl!, notes: [] };
  }

  const show = showTitle;
  const ep = episodeTitle;
  return resolveByTitles(
    http,
    { source: 'pocketcasts', pageUrl, showTitle: show, episodeTitle: ep, feedUrl },
    {
      showMissing: () =>
        new ResolveError('not_found', `Couldn't find "${show}" in Apple's public podcast directory.`, 'Try list_episodes with the show name, or share an Apple Podcasts link.'),
      episodeMissing: (s) =>
        new ResolveError(
          'not_found',
          `Found the feed for "${show}", but couldn't match the episode "${ep}" in it.`,
          `Call list_episodes with ${s.feedUrl} and pick the episode from there.`,
        ),
    },
  );
}
