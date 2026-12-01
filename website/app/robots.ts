import type { MetadataRoute } from 'next';
import { SITE_URL } from '@/lib/site';

// Nothing is disallowed: Google renders /demo with the scripts, the worker and
// the WebAssembly under /_next and /sqlite-viewer.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: '*', allow: '/' },
    sitemap: `${SITE_URL}/sitemap.xml`
  };
}
