/**
 * Build Script for SQLite Explorer Extension
 *
 * Compiles TypeScript source files into JavaScript bundles for:
 * - Node.js extension (main VS Code extension)
 * - Browser extension (for vscode.dev)
 * - Node.js worker (SQLite database operations)
 * - Browser worker (for vscode.dev)
 *
 * Uses esbuild for fast compilation with polyfills for browser compatibility.
 */

import esbuild from "esbuild";
import { polyfillNode } from "esbuild-plugin-polyfill-node";

import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import { createHash } from 'node:crypto';
import { verifyQueryPlanArtifacts } from './build-query-plan.mjs';
import { buildCodiconSubset, collectCodiconClasses, readCodiconSources } from './lib/codicon-subset.mjs';
import { freshSqlJsGlue } from './lib/fresh-sqljs.mjs';

verifyQueryPlanArtifacts(undefined, { includeBuildAssets: false });

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Resolve paths relative to project root.
 */
const resolve = (...args) => path.resolve(__dirname, '..', ...args);

// Development mode flag
const DEV = !!process.env.DEV;
console.log({ DEV });

// Output directory
const outDir = resolve('out');

/**
 * Convert environment variables to esbuild define object.
 */
function envToDefine(env) {
  const metaEnv = Object.fromEntries(Object.entries(env).map(([k, v]) => [`import.meta.env.${k}`, JSON.stringify(v)]));
  console.log(metaEnv);
  return metaEnv;
}

/**
 * Base esbuild configuration shared by all builds.
 */
const config = {
  bundle: true,
  minify: !DEV,
  sourcemap: DEV,
  loader: {
    '.bin': 'file',
  },
};

/**
 * Base configuration for extension main entry point.
 */
const baseConfig = {
  ...config,
  entryPoints: [resolve('src/main.ts')],
  format: 'cjs',
  target: 'es2022',
  external: ['vscode', 'worker_threads'],
  define: {
    ...envToDefine({
      DEV,
      VITE_VSCODE: true,
    }),
  },
};

/**
 * Base configuration for worker entry point.
 * Removed default format to enforce explicit selection in targets.
 */
const baseWorkerConfig = {
  ...config,
  entryPoints: [resolve('src/databaseWorker.ts')],
  target: 'es2022',
  define: {
    ...envToDefine({
      DEV,
      VITE_VSCODE: true,
    }),
    // Point to assets directory for sql.js WASM file
    'import.meta.url': '"file:./assets/"',
  },
};

/**
 * Compile Node.js main extension bundle.
 * This runs in VS Code's extension host process.
 */
const compileNodeMain = () =>
  esbuild.build({
    ...baseConfig,
    outfile: resolve(outDir, 'extension.js'),
    platform: 'node',
    format: 'cjs',
    define: {
      ...baseConfig.define,
      ...envToDefine({
        DEV,
        VSCODE_BROWSER_EXT: false,
      }),
    }
  });

/** Bundles the sql.js glue through freshSqlJsGlue; `counts` records the bundles it changed. */
const freshSqlJsModules = (counts, bundle) => ({
  name: 'fresh-sqljs-modules',
  setup(build) {
    build.onLoad({ filter: /[\\/]vendor[\\/]sql\.js[\\/]sql-wasm\.js$/ }, async args => {
      counts.set(bundle, (counts.get(bundle) ?? 0) + 1);
      return { loader: 'js', contents: freshSqlJsGlue(await fs.promises.readFile(args.path, 'utf8')) };
    });
  }
});
const freshSqlJsCounts = new Map();

/**
 * Compile browser main extension bundle.
 * This runs in vscode.dev's web worker environment.
 */
const compileBrowserMain = () =>
  esbuild.build({
    ...baseConfig,
    outfile: resolve(outDir, 'extension-browser.js'),
    platform: 'browser',
    // CommonJS, NOT iife: the VS Code Web extension host loads the extension
    // entry as a CommonJS module and calls `module.exports.activate(context)`.
    // An iife bundle exports nothing on module.exports, so `activate` is never
    // found — the extension "activates" (the module loads) but its activate()
    // never runs, no custom editor is registered, and databases spin forever on
    // the loading screen in vscode.dev. This is the root cause of #418 (the web
    // build never worked). Desktop already uses cjs; the browser entry must too.
    format: 'cjs',
    mainFields: ['browser', 'module', 'main'],
    external: [
      ...baseConfig.external,
      'process',
      'worker_threads',
      'child_process',
      'os',
      'fs',
      'path',
      'stream',
      'stream/web',
      'node-fetch',
    ],
    alias: {
      'path': resolve('src/empty.js'),
    },
    define: {
      ...baseConfig.define,
      ...envToDefine({
        DEV,
        VSCODE_BROWSER_EXT: true,
      }),
    },
    plugins: [
      freshSqlJsModules(freshSqlJsCounts, 'extension-browser.js'),
      polyfillNode({
        polyfills: {
          buffer: true,
        }
      })
    ],
  });

/**
 * Compile Node.js worker bundle.
 * This runs SQLite operations in a separate thread.
 */
const compileNodeWorker = () =>
  esbuild.build({
    ...baseWorkerConfig,
    outfile: resolve(outDir, 'worker.cjs'),
    platform: 'node',
    format: 'cjs',
    external: ['worker_threads', 'node:v8'],
    plugins: [freshSqlJsModules(freshSqlJsCounts, 'worker.cjs')],
    define: {
      ...baseWorkerConfig.define,
      ...envToDefine({
        DEV,
        VSCODE_BROWSER_EXT: false,
      })
    },
  });

/**
 * Compile the process a save starts for its SQLite work where the bundled
 * runtime does not do it (src/saveChild.ts, src/saveChildHost.ts). The editor
 * runs it as Node, from the extension host and from the worker.
 */
const compileSaveChild = () =>
  esbuild.build({
    ...config,
    entryPoints: [resolve('src/saveChild.ts')],
    outfile: resolve(outDir, 'save-child.cjs'),
    target: 'es2022',
    platform: 'node',
    format: 'cjs',
    define: {
      ...config.define,
      ...envToDefine({
        DEV,
        VITE_VSCODE: true,
        VSCODE_BROWSER_EXT: false,
      })
    },
  });

/**
 * Bundle the standalone website worker from its authored source. The source
 * imports the canonical TypeScript view helpers, preventing parser drift.
 */
const webDemoWorkerSourcePath = resolve('website', 'src', 'sqlite-viewer', 'worker.js');

const bundleWebDemoWorker = async () => {
  const outfile = resolve('website', 'public', 'sqlite-viewer', 'worker.js');
  const result = await esbuild.build({
    entryPoints: [webDemoWorkerSourcePath],
    outfile,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2020',
    // This tracked artifact must be byte-stable regardless of the extension's
    // development build mode.
    minify: true,
    write: false,
  });
  if (result.outputFiles.length !== 1) {
    throw new Error(`Expected one standalone website worker output, received ${result.outputFiles.length}`);
  }
  const bundledSource = result.outputFiles[0].text;
  // Hash the complete generated bundle, not just its entry point. Any imported
  // helper change therefore changes the marker checked by the unit harness.
  const digest = createHash('sha256').update(bundledSource).digest('hex');
  fs.writeFileSync(
    outfile,
    `/*! sqlite-viewer-bundle-sha256:${digest} */\n${bundledSource}`
  );
};

/**
 * Copy assets to output directory.
 * Ensures the webview HTML and WASM files are available.
 */
const copyAssets = async () => {
  // Create assets directory
  const assetsDir = resolve(outDir, '..', 'assets');
  if (!fs.existsSync(assetsDir)) {
    fs.mkdirSync(assetsDir, { recursive: true });
  }

  // Always refresh from the pinned fork. A stale stock asset is incompatible
  // with the vendored glue and would otherwise fail only when the worker boots.
  const wasmSrc = resolve('vendor', 'sql.js', 'sql-wasm.wasm');
  const wasmDst = resolve(assetsDir, 'sqlite3.wasm');
  fs.copyFileSync(wasmSrc, wasmDst);
  console.log('Copied vendored sql.js WASM to assets/');

  // Ship only the two codicon runtime files (css + the ttf it @font-face's)
  // under assets/, so the .vsix never carries the 4.6MB @vscode/codicons
  // package (2.3MB src/ SVGs, a 1.2MB preview HTML, ...). The extension serves
  // codicons from assets/codicons/ (editorController). Both are subset to the
  // classes the UI sources name, which the scan derives on every build so a
  // new icon cannot ship without its glyph.
  const codiconsPackage = resolve('node_modules', '@vscode', 'codicons');
  const codiconsSrc = resolve(codiconsPackage, 'dist');
  const codiconsDst = resolve(assetsDir, 'codicons');
  fs.mkdirSync(codiconsDst, { recursive: true });
  const usedCodicons = collectCodiconClasses(readCodiconSources(resolve()));
  const codicons = buildCodiconSubset({
    css: fs.readFileSync(resolve(codiconsSrc, 'codicon.css'), 'utf8'),
    font: fs.readFileSync(resolve(codiconsSrc, 'codicon.ttf')),
    usedClasses: usedCodicons,
    sourceLabel: `@vscode/codicons ${JSON.parse(fs.readFileSync(resolve(codiconsPackage, 'package.json'), 'utf8')).version}`
  });
  fs.writeFileSync(resolve(codiconsDst, 'codicon.css'), codicons.css);
  fs.writeFileSync(resolve(codiconsDst, 'codicon.ttf'), codicons.font);
  console.log(`Subset codicons to ${usedCodicons.length} classes (${codicons.codePoints.length} code points) in assets/codicons/`);

  const demoAssetsDir = resolve('website', 'public', 'sqlite-viewer');
  fs.mkdirSync(demoAssetsDir, { recursive: true });
  fs.copyFileSync(
    resolve('vendor', 'sql.js', 'sql-wasm.js'),
    resolve(demoAssetsDir, 'sql-wasm.js')
  );
  fs.copyFileSync(wasmSrc, resolve(demoAssetsDir, 'sql-wasm.wasm'));
  console.log('Copied vendored sql.js runtime to website/public/sqlite-viewer/');
  // The demo viewer runs the same UI, so it serves the same subset itself
  // instead of fetching the full font and stylesheet from a CDN.
  fs.writeFileSync(resolve(demoAssetsDir, 'codicon.css'), codicons.css);
  fs.writeFileSync(resolve(demoAssetsDir, 'codicon.ttf'), codicons.font);
  console.log('Wrote the codicon subset to website/public/sqlite-viewer/');
};

/**
 * Bundle the webview HTML from separate source files.
 *
 * Reads the template HTML, CSS, and JavaScript files from core/ui/
 * and bundles them into a single viewer.html file.
 *
 * Source files:
 * - core/ui/viewer.template.html - HTML template with placeholders
 * - core/ui/viewer.css - CSS styles
 * - core/ui/viewer.js - JavaScript logic
 *
 * Output:
 * - core/ui/viewer.html - Bundled HTML file ready for the webview
 */
const bundleWebview = async () => {
  const templatePath = resolve('core', 'ui', 'viewer.template.html');
  const cssPath = resolve('core', 'ui', 'viewer.css');
  const jsPath = resolve('core', 'ui', 'viewer.js');
  const outputPath = resolve('core', 'ui', 'viewer.html');

  // Read source files
  const template = fs.readFileSync(templatePath, 'utf-8');
  const css = fs.readFileSync(cssPath, 'utf-8');

  // Bundle JavaScript using esbuild
  // This allows using imports/exports in viewer.js and its modules
  let finalJs = '';
  const jsResult = await esbuild.build({
    entryPoints: [jsPath],
    bundle: true,
    write: false,
    minify: !DEV,
    format: 'iife',
    target: 'es2020',
    loader: {
      '.js': 'js',
      '.ts': 'ts'
    }
  });
  finalJs = jsResult.outputFiles[0].text;

  // Optionally minify CSS in production mode
  let finalCss = css;
  if (!DEV) {
    try {
      const cssResult = await esbuild.transform(css, {
        loader: 'css',
        minify: true,
      });
      finalCss = cssResult.code;
    } catch (err) {
      console.warn('CSS minification failed, using original:', err.message);
    }
  }

  // Bundle: replace placeholders with actual content.
  // Use function replacers so literal "$&"/"$1"-style sequences inside the
  // bundled JS/CSS (e.g. regex replacement strings) aren't reinterpreted as
  // String.replace() substitution patterns.
  const bundled = template
    .replace('<!--STYLES-->', () => finalCss)
    .replace('<!--SCRIPTS-->', () => finalJs);

  // Write the bundled HTML
  fs.writeFileSync(outputPath, bundled, 'utf-8');
  console.log('Bundled webview: core/ui/viewer.html');
};

/**
 * Bundle the web demo viewer HTML.
 *
 * Creates a standalone viewer for the website demo that uses
 * parent window communication instead of VS Code API.
 *
 * Output:
 * - website/public/sqlite-viewer/viewer.html - Bundled HTML for web demo
 */
const bundleWebDemoViewer = async () => {
  const templatePath = resolve('core', 'ui', 'viewer.template.html');
  const cssPath = resolve('core', 'ui', 'viewer.css');
  const jsPath = resolve('core', 'ui', 'web-viewer.js');
  const outputDir = resolve('website', 'public', 'sqlite-viewer');
  const outputPath = resolve(outputDir, 'viewer.html');

  // Ensure output directory exists
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  // Read source files
  const template = fs.readFileSync(templatePath, 'utf-8');
  const css = fs.readFileSync(cssPath, 'utf-8');

  // Plugin to replace api.js imports with web-api.js
  const webApiPlugin = {
    name: 'web-api-plugin',
    setup(build) {
      // Intercept imports of api.js and redirect to web-api.js
      build.onResolve({ filter: /\/api\.js$/ }, args => {
        // Only redirect if it's from the modules directory
        if (args.importer.includes('core/ui/modules') || args.importer.includes('core/ui/web-viewer')) {
          return {
            path: resolve('core', 'ui', 'modules', 'web-api.js'),
          };
        }
        return null;
      });
    }
  };

  // Bundle JavaScript using esbuild with web-api plugin
  let finalJs = '';
  try {
    const jsResult = await esbuild.build({
      entryPoints: [jsPath],
      bundle: true,
      write: false,
      minify: !DEV,
      format: 'iife',
      target: 'es2020',
      plugins: [webApiPlugin],
      loader: {
        '.js': 'js',
        '.ts': 'ts'
      }
    });
    finalJs = jsResult.outputFiles[0].text;
  } catch (err) {
    // Fail the build: returning here left the tracked demo viewer stale while
    // the build reported success.
    throw new Error('Web demo JS bundling failed', { cause: err });
  }

  // Minify CSS in production mode
  let finalCss = css;
  if (!DEV) {
    try {
      const cssResult = await esbuild.transform(css, {
        loader: 'css',
        minify: true,
      });
      finalCss = cssResult.code;
    } catch (err) {
      console.warn('CSS minification failed, using original:', err.message);
    }
  }

  // Bundle: replace placeholders with actual content
  // The web demo serves the codicon subset beside this page (copyAssets);
  // the VS Code extension injects its local copy through the webview URI.
  const codiconLink = '<link rel="stylesheet" href="codicon.css">';

  const bundled = template
    .replace('<!--HEAD-->', () => codiconLink)
    .replace('<!--STYLES-->', () => finalCss)
    .replace('<!--SCRIPTS-->', () => finalJs)
    .replace('nonce="<!--NONCE-->"', ''); // Remove nonce for static web demo

  // Write the bundled HTML
  fs.writeFileSync(outputPath, bundled, 'utf-8');
  console.log('Bundled web demo viewer: website/public/sqlite-viewer/viewer.html');
};

/**
 * Validate that required output files exist after build.
 * Throws error if any required files are missing.
 */
const validateBuildOutputs = () => {
  const requiredFiles = [
    'out/extension.js',
    'out/extension-browser.js',
    'out/worker.cjs',
    'out/save-child.cjs',
    'assets/sqlite3.wasm',
    'core/ui/viewer.html',
    'website/public/sqlite-viewer/worker.js',
    'website/public/sqlite-viewer/sql-wasm.js',
    'website/public/sqlite-viewer/sql-wasm.wasm'
  ];

  const missingFiles = requiredFiles.filter(file => !fs.existsSync(resolve(file)));
  if (missingFiles.length > 0) {
    throw new Error(`Build validation failed: missing files: ${missingFiles.join(', ')}`);
  }

  // Keep the measured telemetry savings while allowing the SQL workspace to
  // grow. These are shipped byte sizes; readable development builds are exempt.
  if (!DEV) {
    const entryBudgets = {
      'out/extension.js': 750_000,
      'out/extension-browser.js': 800_000,
    };
    for (const [file, budget] of Object.entries(entryBudgets)) {
      const bytes = fs.statSync(resolve(file)).size;
      if (bytes > budget) {
        throw new Error(`Bundle size budget exceeded: ${file} is ${bytes} bytes (budget ${budget})`);
      }
    }
  }
};

/**
 * Main compilation function.
 * Runs all build targets in parallel for speed with proper error handling.
 */
const compileExt = async (target) => {
  // Define build tasks with names for error reporting
  const buildTasks = [
    { name: 'compileNodeMain', fn: compileNodeMain },
    { name: 'compileBrowserMain', fn: compileBrowserMain },
    { name: 'compileNodeWorker', fn: compileNodeWorker },
    { name: 'compileSaveChild', fn: compileSaveChild },
    { name: 'bundleWebDemoWorker', fn: bundleWebDemoWorker },
    { name: 'copyAssets', fn: copyAssets },
    { name: 'bundleWebview', fn: bundleWebview },
    { name: 'bundleWebDemoViewer', fn: bundleWebDemoViewer },
  ];

  // Run all tasks in parallel and collect results
  const results = await Promise.allSettled(buildTasks.map(task => task.fn()));

  // Check for failures and report which tasks failed
  const failures = results
    .map((result, idx) => ({ result, task: buildTasks[idx] }))
    .filter(({ result }) => result.status === 'rejected');

  if (failures.length > 0) {
    console.error('\n=== Build Failures ===');
    for (const { result, task } of failures) {
      console.error(`\n[${task.name}] FAILED:`);
      console.error(result.reason);
    }
    throw new Error(`Build failed: ${failures.length} task(s) failed: ${failures.map(f => f.task.name).join(', ')}`);
  }

  // Both bundles that run sql.js must load a module per call (freshSqlJsModules).
  for (const bundle of ['extension-browser.js', 'worker.cjs']) {
    if (!freshSqlJsCounts.get(bundle)) {
      throw new Error(`Build failed: ${bundle} does not bundle vendor/sql.js/sql-wasm.js through freshSqlJsModules`);
    }
  }

  // VS Code Web runs sql.js in the extension host (Trusted Types blocks blob
  // workers, #418), so no browser worker bundle is built. Remove one left by an
  // older build so local packaging cannot ship it.
  fs.rmSync(resolve(outDir, 'worker-browser.js'), { force: true });

  // Validate all required outputs exist
  validateBuildOutputs();
  verifyQueryPlanArtifacts();
};

// Run if executed directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.env.VSCODE_EXT_TARGET;
  compileExt(target).then(() => {
    console.log('Compilation completed.');
  }).catch((error) => {
    console.error('Compilation failed.', error);
    process.exit(1);
  });
}
