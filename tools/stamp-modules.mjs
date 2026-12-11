#!/usr/bin/env node
/**
 * Cache-bust the site's unbundled ES modules: write an import map into index.html that pins every module the page can
 * load to `?v=<content hash>`, and stamp the app.js / styles.css tags the same way.
 *
 * GitHub Pages serves files with max-age=600, so without this a browser can run a new web/app.js against a cached
 * older module it imports. With it, a module's URL changes exactly when its content does, and every importer still
 * resolves to that one URL (one module instance). Run after editing any module, or after moving the js/ submodule
 * (`npm run stamp`; `npm run build:studio` runs it too).
 *
 * The set is the import closure of web/*.js - static imports, re-exports and string-literal `import()` - which reaches
 * into the engine and LocalFold's refold in js/ (sokrypton/colabfold-js). It is the closure and not js/ whole because
 * js/ holds ~400 modules the page never loads, and the closure is exact: a module the page cannot reach needs no pin,
 * and one it can is pinned whichever directory it is in. A `import()` of a computed path would escape it, so one
 * throws here.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = join(ROOT, 'index.html');
const START = '<!-- module-versions:start (tools/stamp-modules.mjs) -->';
const END = '<!-- module-versions:end -->';

const hash = (path) => createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 10);

/** The relative specifiers a module imports: `from '...'`, `import '...'` and `import('...')`. */
function specifiers(path) {
  const source = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
  const found = [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)(['"])(\.{1,2}\/[^'"]+)\1/g)].map((m) => m[2]);
  if (/\bimport\s*\(\s*(?!['"])/.test(source.replace(/import\s*\(\s*\/\*[^]*?\*\/\s*/g, 'import('))) {
    throw new Error(`${relative(ROOT, path)}: an import() of a computed path - the stamp cannot follow it`);
  }
  return found;
}

const modules = new Set();
const queue = readdirSync(join(ROOT, 'web')).filter((n) => n.endsWith('.js')).map((n) => join(ROOT, 'web', n));
while (queue.length) {
  const path = queue.pop();
  if (modules.has(path)) continue;
  if (!existsSync(path)) throw new Error(`${relative(ROOT, path)}: imported and missing (is the js/ submodule checked out?)`);
  modules.add(path);
  for (const spec of specifiers(path)) if (spec.endsWith('.js')) queue.push(resolve(dirname(path), spec));
}
const imports = Object.fromEntries([...modules].sort().map((p) => {
  const url = `./${relative(ROOT, p).split('\\').join('/')}`;
  return [url, `${url}?v=${hash(p)}`];
}));

let html = readFileSync(PAGE, 'utf8');
const block = `${START}\n    <script type="importmap">\n${JSON.stringify({ imports }, null, 2)
  .split('\n').map((l) => `      ${l}`).join('\n')}\n    </script>\n    ${END}`;
if (html.includes(START)) {
  html = html.slice(0, html.indexOf(START)) + block + html.slice(html.indexOf(END) + END.length);
} else {
  // The import map must come before the first module script.
  const at = html.indexOf('<script type="module"');
  if (at < 0) throw new Error('index.html: no module script to place the import map before');
  html = `${html.slice(0, at)}${block}\n    ${html.slice(at)}`;
}
html = html
  .replace(/src="\.\/web\/app\.js(\?v=\w+)?"/, `src="./web/app.js?v=${hash(join(ROOT, 'web/app.js'))}"`)
  .replace(/href="\.\/web\/styles\.css(\?v=\w+)?"/, `href="./web/styles.css?v=${hash(join(ROOT, 'web/styles.css'))}"`);
writeFileSync(PAGE, html);
console.log(`stamped ${modules.size} modules`);
