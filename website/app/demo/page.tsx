/**
 * Web Demo Page
 *
 * Standalone SQLite database viewer that runs entirely in the browser.
 * Users can upload their own .db files or load sample databases.
 *
 * Architecture:
 * - Uses sql.js (SQLite compiled to WebAssembly) running in a Web Worker
 * - Communicates with worker via postMessage/onmessage
 * - Renders the database using an iframe containing the viewer UI
 *
 * Performance:
 * - This page is statically generated (no server-side rendering needed)
 * - Served from Vercel's edge CDN for fast global delivery
 * - All database operations happen client-side in WebAssembly
 */

import type { Metadata } from 'next';
import Footer from '@/components/Footer';
import { pageMetadata } from '@/lib/site';
import DemoAbout from './DemoAbout';
import DemoClient from './DemoClient';

// Force static generation - this page has no server-side data requirements
// and can be pre-rendered at build time for optimal performance.
// This eliminates serverless function cold starts, improving TTFB globally.
export const dynamic = 'force-static';

export const metadata: Metadata = pageMetadata({
  path: '/demo',
  title: 'Online SQLite viewer and editor | SQLite Explorer',
  description:
    'Open a .db or .sqlite file in your browser. Browse tables, edit rows, run SQL and export to CSV or JSON. SQLite runs in the page, so the file is never uploaded.'
});

// The description and the footer are server components handed to the client
// one, so the page's HTML says what it is before any script runs.
export default function DemoPage() {
  return <DemoClient about={<DemoAbout />} footer={<Footer />} />;
}
