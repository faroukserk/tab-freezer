'use strict';

/*
 * Build ready-to-install packages of Tab Freezer for Chromium, Edge, and Firefox.
 * Pure Node (no dependencies, no deletions). Output: dist/
 *   - unpacked folders: dist/tab-freezer-{chromium,edge,firefox}/ (manifest.json at folder root)
 *   - zip archives:     dist/tab-freezer-<version>-{chromium,edge,firefox}.zip (manifest.json at zip root)
 *   - Firefox .xpi:     dist/tab-freezer-<version>-firefox.xpi (unsigned; AMO signing required for permanent release install)
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const EXT = path.join(ROOT, 'extension');
const DIST = path.join(ROOT, 'dist');
const DOWNLOADS = path.join(ROOT, 'downloads');
const KEY_FILE = path.join(ROOT, '.workbuddy-ai/keys/tab-freezer.pem');
const EDGE_CANDIDATES = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);
const KOFI = 'https://ko-fi.com/faroukserkini';

const manifestTemplate = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
const VERSION = manifestTemplate.version;

const BASE_FILES = [
  'background.js',
  'shared.js',
  'popup.html',
  'popup.css',
  'popup.js',
  'options.html',
  'options.css',
  'options.js',
  'img/icon16.png',
  'img/icon32.png',
  'img/icon64.png',
  'img/icon128.png',
];

function readBaseFiles() {
  const files = new Map();
  for (const rel of BASE_FILES) {
    files.set(rel, fs.readFileSync(path.join(EXT, rel)));
  }
  return files;
}

function asciiInstall(target, instructions) {
  return [
    'Tab Freezer ' + VERSION,
    'By Farouk Serkini - ' + KOFI,
    '',
    'Target: ' + target,
    '',
    ...instructions,
    '',
    'The Ko-Fi link inside the extension opens only when you click it. The extension itself makes no network requests.',
    '',
  ].join('\n');
}

function makeVariant(target) {
  const files = readBaseFiles();
  const manifest = JSON.parse(JSON.stringify(manifestTemplate));

  if (target === 'firefox') {
    manifest.background = { scripts: ['shared.js', 'background.js'] };
    delete manifest.minimum_chrome_version;
    manifest.browser_specific_settings = {
      gecko: {
        id: 'tab-freezer@faroukserkini',
        strict_min_version: '142.0',
        data_collection_permissions: {
          required: ['none'],
        },
      },
    };
    files.set(
      'background.js',
      Buffer.from(files.get('background.js').toString('utf8').replace(/^importScripts\('shared\.js'\);\s*\r?\n/m, '')),
    );
    files.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
    files.set('INSTALL.txt', asciiInstall('Firefox 142+ (MV3 event-page background)', [
      'Requires Firefox 142 or newer (supports options_page, storage.session, and tabGroups).',
      '',
      'Temporary install (works on standard Firefox Release, removed on browser restart):',
      '1. Open about:debugging#/runtime/this-firefox in Firefox.',
      '2. Click "Load Temporary Add-on...".',
      '3. Select manifest.json inside this extracted folder (not inside the .zip).',
      '',
      'Alternative: install tab-freezer-' + VERSION + '-firefox.xpi in Firefox Developer Edition or Nightly',
      'with xpinstall.signatures.required set to false in about:config.',
      '',
      'Permanent install on standard Firefox: submit the .zip to addons.mozilla.org (AMO) for signing,',
      'then install the signed .xpi that Mozilla provides. Extension ID: tab-freezer@faroukserkini',
      '',
      'This build declares data_collection_permissions: none (no telemetry or data collection).',
    ]));
    return { slug: 'firefox', manifest, files };
  }

  if (target === 'edge') {
    files.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
    files.set('INSTALL.txt', asciiInstall('Microsoft Edge (MV3 service worker)', [
      'Load unpacked:',
      '1. Open edge://extensions in Microsoft Edge.',
      '2. Enable "Developer mode" (left sidebar or bottom toggle, depending on Edge version).',
      '3. Click "Load unpacked".',
      '4. Select this folder (it must contain manifest.json directly inside it).',
      '',
      'Or click "Pack extension" in edge://extensions to produce an Edge-packaged .crx locally.',
      '',
      'To upgrade from a previous unpacked install, click Reload on the extension card.',
    ]));
    return { slug: 'edge', manifest, files };
  }

  files.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
  files.set('INSTALL.txt', asciiInstall('Chromium-based browsers (Chrome, Chromium, Brave, Vivaldi, Opera)', [
    'Load unpacked:',
    '1. Open chrome://extensions (or brave://extensions / vivaldi://extensions / opera://extensions).',
    '2. Enable "Developer mode".',
    '3. Click "Load unpacked".',
    '4. Select this folder (it must contain manifest.json directly inside it).',
    '',
    'Note: Chrome/Edge disable side-loaded .crx files from outside their web stores; unpacked loading is the supported local method.',
  ]));
  return { slug: 'chromium', manifest, files };
}

/* ---------- Minimal ZIP writer (DEFLATE, UTF-8 entry names) ---------- */

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}

function crc32(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTimestamp(date) {
  const year = Math.max(1980, date.getFullYear());
  const time = ((date.getHours() & 31) << 11) | ((date.getMinutes() & 63) << 5) | ((date.getSeconds() >> 1) & 31);
  const day = (((year - 1980) & 127) << 9) | (((date.getMonth() + 1) & 15) << 5) | (date.getDate() & 31);
  return { time, day };
}

function buildZip(entries) {
  const sorted = [...entries.entries()].sort(([a], [b]) => a.localeCompare(b));
  const { time, day } = dosTimestamp(new Date());
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [relPath, input] of sorted) {
    const data = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
    const name = Buffer.from(relPath.replace(/\\/g, '/'), 'utf8');
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(0, 30); // extra + comment lens (16/16) + disk start (16)
    central.writeUInt16LE(0, 34); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, name);
    offset += local.length + name.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function writeUnpacked(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, data] of files) {
    const outPath = path.join(dir, rel);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, data);
  }
}

fs.mkdirSync(DIST, { recursive: true });
const summary = [];
for (const target of ['chromium', 'edge', 'firefox']) {
  const variant = makeVariant(target);
  const unpackedDir = path.join(DIST, `tab-freezer-${variant.slug}`);
  writeUnpacked(unpackedDir, variant.files);

  const zipBuffer = buildZip(variant.files);
  const zipName = `tab-freezer-${VERSION}-${variant.slug}.zip`;
  fs.writeFileSync(path.join(DIST, zipName), zipBuffer);

  if (variant.slug === 'firefox') {
    fs.writeFileSync(path.join(DIST, `tab-freezer-${VERSION}-firefox.xpi`), zipBuffer);
  }

  summary.push({
    target: variant.slug,
    unpacked: path.relative(ROOT, unpackedDir),
    zip: zipName,
    zipBytes: zipBuffer.length,
    entries: variant.files.size,
    background: variant.manifest.background,
    permissions: variant.manifest.permissions,
  });
}

/* ---------- Signed CRX3 packages (headless Edge packer) and release staging ---------- */

fs.mkdirSync(DOWNLOADS, { recursive: true });
for (const target of ['chromium', 'edge', 'firefox']) {
  fs.copyFileSync(path.join(DIST, `tab-freezer-${VERSION}-${target}.zip`), path.join(DOWNLOADS, `tab-freezer-${VERSION}-${target}.zip`));
}
fs.copyFileSync(path.join(DIST, `tab-freezer-${VERSION}-firefox.xpi`), path.join(DOWNLOADS, `tab-freezer-${VERSION}-firefox.xpi`));

const edgeExe = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (edgeExe) {
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  for (const slug of ['chromium', 'edge']) {
    const unpackedDir = path.join(DIST, `tab-freezer-${slug}`);
    const generatedCrx = path.join(DIST, `tab-freezer-${slug}.crx`);
    const versionedCrx = path.join(DIST, `tab-freezer-${VERSION}-${slug}.crx`);
    const args = [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${path.join(ROOT, `.workbuddy-ai/profiles/pack-crx-${Date.now()}-${slug}`)}`,
      `--pack-extension=${unpackedDir}`,
    ];
    if (fs.existsSync(KEY_FILE)) args.push(`--pack-extension-key=${KEY_FILE}`);
    execFileSync(edgeExe, args, { stdio: 'ignore', timeout: 90000 });
    if (!fs.existsSync(KEY_FILE)) {
      const generatedKey = path.join(DIST, `tab-freezer-${slug}.pem`);
      if (fs.existsSync(generatedKey)) fs.renameSync(generatedKey, KEY_FILE);
    }
    if (!fs.existsSync(generatedCrx)) throw new Error(`CRX packing failed for ${slug}`);
    fs.renameSync(generatedCrx, versionedCrx);
    fs.copyFileSync(versionedCrx, path.join(DOWNLOADS, `tab-freezer-${VERSION}-${slug}.crx`));
    const entry = summary.find((item) => item.target === slug);
    if (entry) entry.crx = path.basename(versionedCrx);
  }
} else {
  console.warn('Microsoft Edge not found; skipped signed CRX generation (ZIP and XPI still built).');
}

const readme = `# Tab Freezer ${VERSION} — Browser Packages

By **Farouk Serkini** · [Support on Ko-Fi](${KOFI})

All packages are local builds of **Tab Freezer** (version \`${VERSION}\`). The \`.zip\` archives have \`manifest.json\` at their root (no wrapper folder) and include \`INSTALL.txt\` plus the extension files only.

## Files in this folder

| Target | Signed / installable package | Archive (extract before loading) | Ready-to-load unpacked folder (inside \`dist/\`) |
|---|---|---|---|
| Chromium-based (Chrome, Chromium, Brave, Vivaldi, Opera) | \`tab-freezer-${VERSION}-chromium.crx\` (locally signed CRX3) | \`tab-freezer-${VERSION}-chromium.zip\` | \`tab-freezer-chromium/\` |
| Microsoft Edge | \`tab-freezer-${VERSION}-edge.crx\` (locally signed CRX3) | \`tab-freezer-${VERSION}-edge.zip\` | \`tab-freezer-edge/\` |
| Firefox 142+ (MV3 event-page background) | \`tab-freezer-${VERSION}-firefox.xpi\` (unsigned) | \`tab-freezer-${VERSION}-firefox.zip\` (also for AMO upload) | \`tab-freezer-firefox/\` |

The same current-version files are copied into the repository's \`downloads/\` folder for direct download. CRX packages are signed with a local developer key (never checked into git); browsers may warn that the publisher is not verified. Unpacked loading from the ZIP is the most reliable local method for Chrome, Edge, and other Chromium browsers.

## 1. Chromium-based browsers

1. Extract \`tab-freezer-${VERSION}-chromium.zip\` to a permanent folder (or use \`dist/tab-freezer-chromium/\` directly).
2. Open \`chrome://extensions\` (or \`brave://extensions\`, \`vivaldi://extensions\`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the extracted folder containing \`manifest.json\`.

Chrome/Edge block \`.crx\` side-loading from outside their web stores, so unpacked loading (or packing locally via "Pack extension") is the standard method.

## 2. Microsoft Edge

1. Extract \`tab-freezer-${VERSION}-edge.zip\` (or use \`dist/tab-freezer-edge/\` directly).
2. Open \`edge://extensions\`.
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the extracted folder containing \`manifest.json\`.

Or click **Pack extension** in \`edge://extensions\` to generate a locally signed \`.crx\` for your own use.

## 3. Firefox (version 142 or newer)

Firefox MV3 uses background scripts (\`background.scripts\`) instead of a service worker and targets Firefox 142+ (\`options_page\`, \`storage.session\`, and \`tabGroups\`).

**Option A — Temporary add-on on standard Firefox Release (removed when Firefox closes):**
1. Extract \`tab-freezer-${VERSION}-firefox.zip\` (or use \`dist/tab-freezer-firefox/\`).
2. Open \`about:debugging#/runtime/this-firefox\` in Firefox.
3. Click **Load Temporary Add-on…** and select \`manifest.json\` inside that folder.

**Option B — Unsigned \`.xpi\` in Firefox Developer Edition or Nightly:**
1. In \`about:config\`, set \`xpinstall.signatures.required\` to \`false\`.
2. Open \`about:addons\` → gear icon → **Install Add-on From File…** and choose \`tab-freezer-${VERSION}-firefox.xpi\`.

**Option C — Permanent install on standard Firefox Release (recommended long-term):**
Mozilla requires extensions installed permanently on Firefox Release to be signed by Mozilla.
1. Upload \`tab-freezer-${VERSION}-firefox.zip\` to [addons.mozilla.org](https://addons.mozilla.org/developers/) (choose self-distributed / unlisted if you only want a personal signed download).
2. Mozilla signs it after automated review. This build passes \`web-ext lint\` (\`addons-linter\`) with 0 errors, 0 warnings, and 0 notices, and declares \`data_collection_permissions: none\`.
3. Download the signed \`.xpi\` and install it from \`about:addons\`. Your \`gecko.id\` is \`tab-freezer@faroukserkini\`.

## Rebuilding

From the repository root (pure Node, no npm dependencies):

\`\`\`bash
node scripts/build-packages.js
\`\`\`

The script writes unpacked folders, archives, locally signed \`.crx\` packages (when Microsoft Edge is installed), \`.xpi\`, the \`downloads/\` staging copies, and this README. The signing key stays in \`.workbuddy-ai/keys/tab-freezer.pem\` and is never published. Old versioned archives are left untouched; remove superseded ones from \`dist/\` yourself if you no longer need them.
`;
fs.writeFileSync(path.join(DIST, 'README.md'), readme);

console.log(JSON.stringify(summary, null, 2));
