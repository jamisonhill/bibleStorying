// Build orchestrator: crawls the site, parses every story, mirrors images
// (resized WebP), and writes the versioned content bundle to ../content.
//
// Incremental: pages whose sitemap <lastmod> is unchanged are reused from the
// existing bundle instead of re-fetched. Run with --full to force a complete
// re-crawl (recommended monthly, in case the site stops updating lastmod).
//
// Usage:  node src/build.ts [--full]

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import {
  SITE_BASE, CONTENT_DIR, STATE_FILE, STATIC_PAGES,
  IMAGE_MAX_WIDTH, IMAGE_WEBP_QUALITY, COLLECTIONS,
  VIDEOS_CONFIG, VIDEO_POSTERS_DIR,
} from './config.ts';
import { fetchText, fetchBytes, headBytes } from './fetch.ts';
import {
  parseNav, parseIndexPage, parseIndexBooklet, parseStoryPage, parseStaticPage, parseSitemap,
} from './parse.ts';
import {
  StorySchema, PageSchema, ManifestSchema, StateSchema,
  type Story, type Page, type Manifest, type State,
} from './schema.ts';
import { loadVideosConfig } from './videos.ts';

const FULL_CRAWL = process.argv.includes('--full');

const sha256 = (buf: Buffer | string) => crypto.createHash('sha256').update(buf).digest('hex');

/** Load prior crawl state, or start fresh on first run / corrupted state. */
async function loadState(): Promise<State> {
  try {
    const raw = JSON.parse(await fs.readFile(STATE_FILE, 'utf8'));
    return StateSchema.parse(raw);
  } catch {
    return { contentVersion: 0, pageLastmod: {}, remoteBytes: {} };
  }
}

/** Load the previously published story JSON for reuse, or null. */
async function loadExistingStory(id: string): Promise<Story | null> {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(CONTENT_DIR, 'stories', `${id.replaceAll('/', '__')}.json`), 'utf8'));
    return StorySchema.parse(raw);
  } catch {
    return null;
  }
}

/** Cached HEAD lookup for remote file sizes (audio/docs stay on the site). */
async function remoteFile(url: string, state: State, refresh: boolean) {
  if (!refresh && state.remoteBytes[url]) return { url, bytes: state.remoteBytes[url] };
  const bytes = await headBytes(url);
  if (bytes == null) return null; // broken link on the site — publish without it
  state.remoteBytes[url] = bytes;
  return { url, bytes };
}

/**
 * Mirror an image into the bundle: download, resize to ≤1200px wide,
 * re-encode as WebP, save under its content hash. Identical source images
 * (cloth art shared across languages) dedupe automatically.
 */
async function mirrorImage(
  url: string,
  cache: Map<string, { path: string; sha256: string; bytes: number }>,
): Promise<{ path: string; sha256: string; bytes: number } | null> {
  if (cache.has(url)) return cache.get(url)!;
  let source: Buffer;
  try {
    source = await fetchBytes(url);
  } catch (err) {
    console.warn(`  ! image fetch failed, story continues without it: ${url} (${String(err)})`);
    return null;
  }
  const entry = await storeImage(source);
  cache.set(url, entry);
  return entry;
}

/**
 * Re-encode an image to WebP and save it under its content hash. Shared by
 * mirrorImage (art fetched from the website) and mirrorPoster (video posters
 * generated locally), so both end up named the same way and are recognised
 * by isMirroredImage below.
 */
async function storeImage(source: Buffer): Promise<{ path: string; sha256: string; bytes: number }> {
  const webp = await sharp(source)
    .resize({ width: IMAGE_MAX_WIDTH, withoutEnlargement: true })
    .webp({ quality: IMAGE_WEBP_QUALITY })
    .toBuffer();
  const hash = sha256(webp);
  const rel = path.join('images', `${hash.slice(0, 16)}.webp`);
  await fs.mkdir(path.join(CONTENT_DIR, 'images'), { recursive: true });
  await fs.writeFile(path.join(CONTENT_DIR, rel), webp);
  return { path: rel.replaceAll(path.sep, '/'), sha256: hash, bytes: webp.length };
}

/** Mirror a video poster frame from local disk into the bundle. */
async function mirrorPoster(fileName: string) {
  return storeImage(await fs.readFile(path.join(VIDEO_POSTERS_DIR, fileName)));
}

/**
 * True for a file this pipeline generated in content/images.
 *
 * Mirrored art is named after the first 16 hex characters of its content hash
 * (see mirrorImage above), so the name itself identifies our own output. The
 * garbage collector below uses this to delete ONLY what it created: anything
 * else in that directory belongs to a human and must be left alone, even
 * though content/ is a generated directory.
 */
export function isMirroredImage(file: string): boolean {
  return /^[0-9a-f]{16}\.webp$/.test(file);
}

/** Write a story/page JSON file and return its bundle reference. */
async function writeJson(relPath: string, data: unknown) {
  const buf = Buffer.from(JSON.stringify(data), 'utf8');
  const full = path.join(CONTENT_DIR, relPath);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, buf);
  return { path: relPath.replaceAll(path.sep, '/'), sha256: sha256(buf), bytes: buf.length };
}

async function main() {
  console.log(`Content build starting (${FULL_CRAWL ? 'FULL' : 'incremental'} crawl)…`);
  const state = await loadState();

  // 1. Sitemap: URL → lastmod, our change-detection signal.
  const sitemap = parseSitemap(await fetchText(new URL('sitemap.xml', SITE_BASE).toString()));
  console.log(`Sitemap: ${sitemap.size} URLs`);

  // 2. Discover collection index pages from the homepage nav.
  const homeHtml = await fetchText(SITE_BASE);
  const indexes = parseNav(homeHtml);
  console.log(`Nav discovery: ${indexes.length} collection/language index pages`);

  const imageCache = new Map<string, { path: string; sha256: string; bytes: number }>();
  const stories = new Map<string, Story>();
  type CollectionLang = { lang: string; storyIds: string[]; booklet: { url: string; bytes: number } | null };
  const collections = new Map<string, { id: string; title: string; languages: CollectionLang[] }>();
  const problems: string[] = [];

  // 3. Walk every index page, then every story it lists (in the site's order).
  for (const idx of indexes) {
    const indexHtml = await fetchText(idx.url);
    const entries = parseIndexPage(indexHtml);
    // The whole-collection PDF sits on the index page itself. A missing link
    // is normal (placeholder languages); a broken one is dropped by remoteFile.
    const bookletUrl = parseIndexBooklet(indexHtml);
    const booklet = bookletUrl ? await remoteFile(bookletUrl, state, FULL_CRAWL) : null;
    console.log(`${idx.collectionId}/${idx.langCode}: ${entries.length} stories listed${booklet ? ', booklet' : ''}`);
    const storyIds: string[] = [];

    for (let order = 0; order < entries.length; order++) {
      const entry = entries[order];
      const slug = path.basename(new URL(entry.url).pathname, '.html').toLowerCase();
      const id = `${idx.collectionId}/${idx.langCode}/${slug}`;

      const lastmod = sitemap.get(entry.url) ?? '';
      const unchanged = !FULL_CRAWL && lastmod && state.pageLastmod[entry.url] === lastmod;
      const existing = unchanged ? await loadExistingStory(id) : null;

      try {
        let story: Story;
        if (existing) {
          // Page unchanged since last crawl — keep the published story but
          // refresh order/crossKey (list position can change independently).
          story = { ...existing, order };
        } else {
          const parsed = parseStoryPage(await fetchText(entry.url), entry.url);
          const imageUrl = parsed.imageUrl ?? entry.imageUrl;
          const image = imageUrl ? await mirrorImage(imageUrl, imageCache) : null;
          const audio = parsed.audioUrl ? await remoteFile(parsed.audioUrl, state, true) : null;
          const docRaw = parsed.docUrl ? await remoteFile(parsed.docUrl, state, true) : null;
          const docKind = parsed.docUrl?.toLowerCase().match(/\.(pdf|docx?)$/)?.[1] as 'pdf' | 'doc' | 'docx' | undefined;

          // crossKey: cloth-art number is shared across languages of the same
          // story; fall back to list position for stories without artwork.
          const clothNum = imageUrl?.match(/bsk_(\d+)\./)?.[1];
          story = StorySchema.parse({
            id,
            collection: idx.collectionId,
            lang: idx.langCode,
            slug,
            order,
            crossKey: clothNum ? `bsk_${clothNum}` : `pos_${order}`,
            title: parsed.title,
            scriptureRef: parsed.scriptureRef,
            paragraphs: parsed.paragraphs,
            image,
            audio,
            doc: docRaw && docKind ? { ...docRaw, kind: docKind } : null,
            sourceUrl: entry.url,
          });
          // A story with no text, no audio, and no document is unusable —
          // that means the page markup changed and needs human eyes.
          if (story.paragraphs.length === 0 && !story.audio && !story.doc) {
            throw new Error(`Story has no text, audio, or document: ${entry.url}`);
          }
          if (lastmod) state.pageLastmod[entry.url] = lastmod;
        }
        stories.set(id, story);
        storyIds.push(id);
      } catch (err) {
        // One bad page must not publish a broken bundle NOR silently vanish
        // from the app: record the failure and fail the build at the end.
        problems.push(`${id}: ${String(err)}`);
      }
    }

    // crossKey links translations of the same story, but a few stories share
    // one cloth artwork (e.g. bsk_3 covers both "Creation of Man & Woman"
    // and "Woman and Serpent"). Disambiguate repeats by occurrence order,
    // which the site keeps consistent across languages: bsk_3, bsk_3#1, …
    const keyCounts = new Map<string, number>();
    for (const id of storyIds) {
      const st = stories.get(id)!;
      const base = st.crossKey.split('#')[0];
      const n = keyCounts.get(base) ?? 0;
      keyCounts.set(base, n + 1);
      const unique = n === 0 ? base : `${base}#${n}`;
      if (st.crossKey !== unique) stories.set(id, { ...st, crossKey: unique });
    }

    const col = collections.get(idx.collectionId) ?? {
      id: idx.collectionId,
      title: idx.collectionTitle,
      languages: [],
    };
    col.languages.push({ lang: idx.langCode, storyIds, booklet });
    collections.set(idx.collectionId, col);
  }

  // Every collection defined in config must have been found in the nav —
  // a missing collection means the site changed and needs human eyes.
  for (const { id, title } of Object.values(COLLECTIONS)) {
    if (!collections.has(id)) problems.push(`Collection "${title}" missing from nav`);
  }
  if (problems.length > 0) {
    console.error(`\nBUILD FAILED — ${problems.length} problem(s):`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }

  // 4. Static pages (About CBS).
  const pages: Page[] = [];
  for (const sp of STATIC_PAGES) {
    const url = new URL(sp.url, SITE_BASE).toString();
    const parsed = parseStaticPage(await fetchText(url), url);
    pages.push(PageSchema.parse({
      id: sp.id, title: sp.title, paragraphs: parsed.paragraphs, links: parsed.links, sourceUrl: url,
    }));
  }

  // 4b. Videos. Declared by hand (see videos.ts) rather than crawled, because
  //     these films were never published on the website. A malformed config or
  //     a missing poster throws, consistent with the never-publish-partial rule.
  const videoConfigs = await loadVideosConfig(VIDEOS_CONFIG);
  const manifestVideos: NonNullable<Manifest['videos']> = {};
  for (const video of videoConfigs) {
    let poster: { path: string; sha256: string; bytes: number } | null = null;
    try {
      poster = await mirrorPoster(video.poster);
    } catch (err) {
      throw new Error(`videos.json: poster "${video.poster}" for "${video.slug}" unreadable (${String(err)})`);
    }
    manifestVideos[video.slug] = {
      id: video.slug,
      title: video.title,
      order: video.order,
      durationSec: video.durationSec,
      poster,
      // Size comes from the config, not a HEAD request: the files may not be
      // hosted yet, and a null here would silently drop the video.
      file: { url: video.url, bytes: video.bytes },
    };
  }

  // 5. Write story/page JSONs and assemble the manifest.
  const manifestStories: Manifest['stories'] = {};
  for (const story of stories.values()) {
    const text = await writeJson(path.join('stories', `${story.id.replaceAll('/', '__')}.json`), story);
    manifestStories[story.id] = {
      id: story.id,
      collection: story.collection,
      lang: story.lang,
      order: story.order,
      crossKey: story.crossKey,
      title: story.title,
      scriptureRef: story.scriptureRef,
      text,
      image: story.image,
      audio: story.audio,
      doc: story.doc,
    };
  }
  const manifestPages: Manifest['pages'] = {};
  for (const page of pages) {
    const text = await writeJson(path.join('pages', `${page.id}.json`), page);
    manifestPages[page.id] = { id: page.id, title: page.title, text };
  }

  // 6. Version bump only when the published content actually changed.
  const fingerprintInput = JSON.stringify({ stories: manifestStories, pages: manifestPages, videos: manifestVideos, collections: [...collections.values()] });
  const fingerprint = sha256(fingerprintInput);
  let previousFingerprint = '';
  let previousGeneratedAt = '';
  try {
    const prev = JSON.parse(await fs.readFile(path.join(CONTENT_DIR, 'manifest.json'), 'utf8'));
    previousFingerprint = prev.fingerprint ?? '';
    previousGeneratedAt = prev.generatedAt ?? '';
  } catch { /* first build */ }

  const changed = fingerprint !== previousFingerprint;
  const contentVersion = changed ? state.contentVersion + 1 : state.contentVersion || 1;
  state.contentVersion = contentVersion;

  const manifest = ManifestSchema.parse({
    schemaVersion: 1,
    contentVersion,
    // Keep the old timestamp when nothing changed. A fresh one would make
    // manifest.json differ on every run, so the nightly workflow would commit
    // and redeploy Pages even though no content changed.
    generatedAt: !changed && previousGeneratedAt ? previousGeneratedAt : new Date().toISOString(),
    collections: [...collections.values()],
    stories: manifestStories,
    pages: manifestPages,
    videos: manifestVideos,
  });
  await fs.writeFile(
    path.join(CONTENT_DIR, 'manifest.json'),
    JSON.stringify({ ...manifest, fingerprint }, null, 1),
  );
  await fs.writeFile(STATE_FILE, JSON.stringify(StateSchema.parse(state), null, 1));

  // 7. Garbage-collect mirrored images no longer referenced by any story.
  //    Image names are content hashes, so replacing a cloth on the website
  //    leaves the previous file orphaned; without this the bundle would grow
  //    forever, and it ships both inside the app and to GitHub Pages.
  //    Video posters live in the same directory and are referenced only by the
  //    manifest, so they must be counted here or the next run would delete them.
  const referenced = new Set([
    ...[...stories.values()].flatMap((s) => (s.image ? [path.basename(s.image.path)] : [])),
    ...Object.values(manifestVideos).flatMap((v) => (v.poster ? [path.basename(v.poster.path)] : [])),
  ]);
  try {
    for (const file of await fs.readdir(path.join(CONTENT_DIR, 'images'))) {
      // Only ever delete our own output. A file someone put here by hand is
      // not ours to remove, however unreferenced it looks.
      if (!isMirroredImage(file)) continue;
      if (!referenced.has(file)) await fs.rm(path.join(CONTENT_DIR, 'images', file));
    }
  } catch { /* no images dir yet */ }

  const totalAudio = [...stories.values()].reduce((sum, s) => sum + (s.audio?.bytes ?? 0), 0);
  console.log(`\nDone. contentVersion=${contentVersion} (${changed ? 'CHANGED' : 'unchanged'})`);
  console.log(`Stories: ${stories.size}  Pages: ${pages.length}  Videos: ${videoConfigs.length}  Images: ${imageCache.size} mirrored`);
  console.log(`Remote audio total: ${(totalAudio / 1e6).toFixed(0)} MB (stays on the website)`);
}

// Only crawl when invoked directly (`node src/build.ts`). Without this guard,
// importing anything from this file — a test, for instance — would kick off a
// full crawl of the live website as a side effect of the import.
if (import.meta.main) {
  main().catch((err) => {
    console.error('BUILD FAILED:', err);
    process.exit(1);
  });
}
