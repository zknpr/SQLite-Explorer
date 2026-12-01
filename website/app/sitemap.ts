import type { MetadataRoute } from 'next';
import { INDEXED_PATHS, SITE_URL } from '@/lib/site';

// No lastmod: a build date would change on every deploy whether or not the
// page did, and Google ignores lastmod from sites where it is not accurate.
export default function sitemap(): MetadataRoute.Sitemap {
  return INDEXED_PATHS.map(path => ({ url: new URL(path, SITE_URL).href }));
}
