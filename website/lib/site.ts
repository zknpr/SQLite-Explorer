/**
 * The site's address, and the metadata each indexable page sets for itself.
 */
import type { Metadata } from 'next';

export const SITE_URL = 'https://sqlite-explorer.zknpr.xyz';
export const SITE_NAME = 'SQLite Explorer';

/** The share image app/opengraph-image.tsx draws, and its description. */
export const OG_IMAGE_ALT = 'SQLite Explorer: a SQLite viewer and editor for VS Code, the desktop and the browser';
export const OG_IMAGE_SIZE = { width: 1200, height: 630 };

// Next adds the generated image only to routes that keep the layout's
// openGraph and twitter objects, so a page that sets its own names it again.
const shareImage = { url: '/opengraph-image', type: 'image/png', alt: OG_IMAGE_ALT, ...OG_IMAGE_SIZE };

/** The pages search engines should index, in sitemap order. */
export const INDEXED_PATHS = ['/', '/demo', '/download'] as const;

/**
 * Title, description, canonical URL and the Open Graph and Twitter cards of
 * one page. Next.js merges a page's metadata over the layout's one top-level
 * key at a time, so a page that sets openGraph replaces the layout's whole
 * object; the shared fields are repeated here. The layout sets no canonical
 * because every route without its own, the 404 page included, would inherit it.
 */
export function pageMetadata({ path, title, description }: {
  path: typeof INDEXED_PATHS[number];
  title: string;
  description: string;
}): Metadata {
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: path },
    openGraph: { type: 'website', locale: 'en_US', siteName: SITE_NAME, url: path, title, description, images: [shareImage] },
    twitter: { card: 'summary_large_image', title, description, images: [shareImage] }
  };
}
