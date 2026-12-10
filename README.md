# @esmj/cns-static-content-cli

Build a Parcel HTML entry into a static, portable export without making the consuming app define its own browser or build config.

## Requirements

- Node.js 24+

## Installation

```bash
npm install @esmj/cns-static-content-cli
```

Shared instructions for agents are shipped in
[`agent/AGENTS.md`](agent/AGENTS.md). They describe how consuming projects
maintain project documentation and monorepo-specific guidance.

## CLI usage

Run from the app or site you want to build:

```bash
npx @esmj/cns-static-content-cli
```

Or after installing locally:

```bash
esmj-cns-static-content-cli
```

Default values:

- project directory: current working directory
- entry: `src/index.html`
- output directory: `dist`
- PurgeCSS content: all `src/**/*.html` and `src/**/*.js` files in the project
- PurgeCSS ignore file: `src/purgeignore.css`
- PurgeCSS enabled: on by default, can be disabled with `--no-purge`

### Supported options

```text
Usage: esmj-cns-static-content-cli [options]

Options:
  --cwd <directory>          Project directory (default: current directory)
  --entry <file>            HTML entry relative to the project (default: src/index.html)
  --out-dir <directory>     Output directory relative to the project (default: dist)
  --purge-content <path>    Additional PurgeCSS content path (repeatable)
  --purge-ignore <file>     CSS selectors to preserve (repeatable)
  --safelist <token>        Exact PurgeCSS selector token to preserve (repeatable)
  --no-clipboard            Do not copy the generated HTML to the clipboard
  --no-purge                Disable PurgeCSS cleanup entirely
  --no-optimize             Disable Parcel production optimization
  --public-url <url>        Parcel public URL (default: /)
  --responsive-css          Measure main height from 1600px to 320px with Playwright
  --responsive-css-debug    Profile with a visible, slowed-down Chromium browser
  --dev                    Start a Parcel dev server with watch mode and HMR
  --watch                  Alias for --dev
  --open                   Open the dev URL in the browser
  --port <port>            Dev server port (default: 1234)
  --host <host>            Dev server host (default: 127.0.0.1)
  --verbose                Print bundler output
  -h, --help               Show help
```

Each `--safelist` value follows PurgeCSS CLI semantics and matches one exact
class/selector token (without a leading dot). For example,
`--safelist leaflet-` preserves the class `.leaflet-`; it does **not** preserve
`.leaflet-container` or every selector with a `leaflet-` prefix. Regex and prefix
matching are not supported by this option. Verify legacy output before migrating
prefix-like safelist values.

### Examples

Static export:

```bash
npx @esmj/cns-static-content-cli --cwd ./packages/site --entry src/landing.html --out-dir build --no-clipboard
```

Dev preview with browser auto-open:

```bash
npx @esmj/cns-static-content-cli --cwd ./packages/site --dev --open --host 0.0.0.0 --port 1234
```

If the consuming project's `package.json` already has a `dev` script that runs
the CLI, either add the option to that script:

```json
{
  "scripts": {
    "dev": "esmj-cns-static-content-cli --dev --open"
  }
}
```

Or leave the script as-is and run `npm run dev -- --open`. In both cases, Parcel
opens the current project's dev URL in the default browser after the first
successful build and a successful server response. If the initial build fails,
fix the error while watch mode remains active; the browser opens after a
successful rebuild. If the preview does not become ready within 30 seconds, the
CLI reports the error and keeps watching.

Development and production use the same output directory (`dist` by default).
When a production build starts, it asks a CLI dev server using that directory
to stop and waits for shutdown before clearing and rebuilding the directory.
The dev command exits; restart it after the build if needed. If shutdown fails,
the build reports an error instead of clearing the output. This coordination
requires the running dev server to use a CLI version that supports it; stop
older dev servers manually. Concurrent builds or new dev servers targeting an
output already being built are rejected. Production builds disable Parcel's
cache to avoid stale asset references after the output directory is cleared.

### Default browser page

Set `page` in the project directory's `.cns-static-content.json` when the content
requires URL parameters:

```json
{
  "page": "/?parentUrl=https%3A%2F%2Fwww.sport.cz%2Farticle"
}
```

The default is `/`. The value must be a local absolute path, optionally with a
query string and fragment, not an external URL. The CLI uses it for `--dev
--open`, responsive CSS measurement, the dev visual-regression screenshot, and
the Playwright E2E `baseURL`. Each local server supplies its own origin; the
configured query reaches the generated content. The path is not a request to
the parent site, and production CORS still applies.

E2E tests must navigate explicitly: use the Playwright `baseURL` fixture with
`await page.goto(baseURL)` to preserve the complete configured URL, including
its fragment. `page.goto('')` drops the fragment, and `page.goto('/')` replaces
the path and query. Explicit Playwright `baseURL` settings override the default.
The project configuration
is also used by the build API when responsive CSS is enabled; `build({ page:
'/?...', responsiveCss: true })` overrides it for that call. A verification
`--config` file supplies `page` for verification and its shared build.
This setting does not add a browser performance budget check.

### Development API proxy

The proxy is disabled unless routes are configured in the project directory's
`.cns-static-content.json`:

```json
{
  "dev": {
    "proxy": {
      "/__proxy/api-web": "https://api-web.sport.cz"
    }
  }
}
```

Run the CLI with `--dev` and use the local prefix in development:

```js
const apiBase = process.env.NODE_ENV === 'production'
  ? 'https://api-web.sport.cz'
  : '/__proxy/api-web';
fetch(`${apiBase}/v1/esports/games`);
```

Parcel replaces `process.env.NODE_ENV` for its development and production builds.
Production continues to use the live API and must satisfy its own CORS and CMS
requirements. Proxy target configuration is not inserted into build output.
Do not put credentials in the configuration, client code, or URLs.

Each explicit HTTP(S) target is the allowlist for its route. Prefixes must start
with `/__proxy/`, consist of letters, digits, `_`, `-` and path separators,
and must not overlap. The prefix is replaced by the target's base path; request
paths and query strings are preserved. Targets cannot include credentials,
queries or fragments. Ambiguous encoded path separators or traversal are rejected.
Only GET and HEAD are supported; cookies, authorization and WebSockets are not
forwarded to API targets. API routes require a local (`localhost`, `127.0.0.1`,
or `[::1]`) same-origin request from a loopback socket, even with `--host
0.0.0.0`. Redirects within the configured target stay on the proxy route;
redirects to other origins or outside the target's base path return 502. Other
routes and HMR continue to reach Parcel. Upstream failures return 502, or 504
after a 10-second timeout. Startup prints route prefixes; failure logs omit
query values.

## What it produces

The build writes three files into the target output directory:

- `staticContent.html` — self-contained HTML with embedded CSS and JavaScript
- `staticContent.css` — standalone CSS
- `staticContent.js` — standalone JavaScript

The build command reports each file's gzip-compressed size in decimal kB
(1 kB = 1,000 bytes). The HTML size includes its embedded CSS and JavaScript.

When building in normal mode, the generated HTML is also copied to the clipboard by default. If clipboard access is unavailable, the files still build successfully and a warning is reported.

The extracted output preserves the meaningful page content from a Parcel build:

- if the generated page contains a `<main>`, it exports that content
- otherwise it falls back to the page `<body>`

## Expected project shape

The consumer project should look like a normal Parcel app, for example:

```text
src/
  index.html
  index.js
  index.css
```

The tool expects a valid HTML entry that Parcel can build and then extracts the useful production markup from the result.

## JavaScript API

```js
import { build } from '@esmj/cns-static-content-cli';

await build({
  cwd: process.cwd(),
  entry: 'src/index.html',
  outDir: 'dist',
  purge: true,
  purgeContent: ['src/**/*.html', 'src/**/*.js'],
  purgeIgnore: ['src/purgeignore.css'],
  purgeSafelist: [],
  optimize: true,
  publicUrl: '/',
  clipboard: true,
  verbose: false,
});
```

The package also exports `parseArguments` and `serve` for advanced use.

### Mock the static-content browser API

Import the mock entry point from a consumer project's source code during
development to provide the static-content host API without requiring the host
environment:

```js
import '@esmj/cns-static-content-cli/mock';
```

Outside production builds, this installs `$resizeStaticContent`,
`$redirectAllLinks`, `$redirect`, `$redirectToUrl`, `DOT.hit`, and
`scriptLoader.load` on `window`. Redirect and analytics calls are logged;
resize and link-redirection calls are no-ops. In production, the module has no
effect, and optimized builds discard its contents. In Node.js environments
without `window`, it also safely does nothing.
The CLI enables Parcel package exports by default, so this import needs no
resolver setting in the project's `package.json`. A custom `.parcelrc` retains
control over its own resolvers.

### Generate responsive height rules

Add `--responsive-css` to a production build to run a post-build browser pass.
It serves the generated `staticContent.html` fragment in a temporary `main`
wrapper, launches headless Chromium through the CLI's Playwright dependency, and
measures that wrapper from 1600px down to 320px in 4px steps. Heights are
rounded to the nearest 0.25rem. The first sampled width where the measured height
changes becomes a `max-width` breakpoint. If an `amp-iframe` inside `main` is
visible at that width, its selector is grouped with the class placeholder.

The generated rules are written to `dist/__CLASS__.css` (or the configured
output directory) and printed to the terminal after the standard build output.
`__CLASS__` is intentionally literal for the consuming application to replace.
This feature is opt-in. Install the matching Chromium browser once; normal builds
do not need it. The Playwright version below matches the CLI's dependency:

```bash
npx --yes playwright@1.65.0 install chromium
esmj-cns-static-content-cli --responsive-css
```

To see and debug the browser during measurement, run:

```bash
esmj-cns-static-content-cli --responsive-css-debug --no-clipboard
```

This enables responsive profiling, opens Chromium visibly, and slows browser
actions by 100 ms. It closes the browser when profiling finishes. A graphical
display and Playwright's full Chromium installation are required.

After the page load event, profiling waits 5 seconds by default, once before
sampling widths. Set the delay in milliseconds in the project configuration:

```json
{
  "responsiveCss": { "waitMs": 1500 }
}
```

The setting does not enable profiling; use a responsive CSS flag or the build
API. An explicit build API `waitMs` overrides the project setting. Use `0` to
disable the delay. The profiler also waits for fonts and an optional selector.
Fixed delays do not guarantee that data is ready or that a measured height is
the largest possible for later content or interactions; check the resulting
page and heights with representative data.

The measurement wrapper supplies a local no-op `$resizeStaticContent` helper;
it is not added to the production HTML or a substitute for testing the CMS
integration. Fetch and XHR failures, including cancelled requests and HTTP
errors, observed during profiling fail the build instead of generating
responsive CSS. Requests still in flight at the final measurement produce a
warning because content may be incomplete. The check covers only requests
observed during the profiling pass. A failure can leave the standard generated
HTML, CSS and JavaScript files in the output directory; the build has not
completed and they have not yet passed the final ES2018 check.

For local responsive measurement and `test:network`, configured `dev.proxy`
targets also map matching direct production fetch/XHR URLs to their local proxy
routes. The longest matching target path wins; duplicate targets are rejected.
Queries are preserved, and the proxy's read-only, header, redirect, and path
restrictions still apply. This browser-only mapping does not change the
production bundle or establish that production-origin CORS works. Requests
from workers or other origins are not rewritten.

The JavaScript build API also accepts `responsiveCss: true` or an options object:

```js
await build({
  responsiveCss: {
    selector: 'main',
    minWidth: 320,
    maxWidth: 1600,
    step: 4,
    viewportHeight: 900,
    roundToRem: 0.25,
    includeAmpIframe: true,
    debug: false,
    waitForSelector: '#content-ready',
    waitMs: 100,
  },
});
```

Use the step setting to trade profiling time for breakpoint precision. Breakpoint
widths are the first sampled widths at which the rounded content height changes.

## Verify a project

`esmj-cns-static-content-cli verify` runs the following checks and prints a summary:

1. `test:unit` runs Jest with the CLI-owned config (the supplied
   `modulePaths`, `testRegex`, asset/style mocks, and `@/` alias).
2. The production static-content build is performed once.
3. `test:size` measures raw output bytes. Defaults are HTML 140/280 KiB,
   CSS 40/80 KiB, and JS 50/100 KiB (soft/hard). HTML includes the embedded
   CSS and JS. Exceeding soft warns; exceeding hard fails verification.
4. `test:e2e` serves the generated `staticContent.html` at the configured page and runs the
   project's Playwright tests.
5. `test:network` opens the production build in Chromium and measures images
   and AJAX (`fetch` and XHR) during page load and for five seconds after the
   load event. Default soft/hard limits are 50/100 KiB per image response,
   3/5 AJAX requests, 50/100 KiB per AJAX response, and 200/500 ms per AJAX
   request. Sizes are decoded response-body bytes, not compressed transfer
   sizes; time runs from request start through the full response. Inline data
   images still present in image elements, video posters, and computed CSS
   (including `::before` and `::after`) at the end of the window are also
   measured once per distinct data URL. Redirects count as separate requests.
   Requests still in flight at the end of the
   observation window, network failures, HTTP errors, and unavailable
   measurements fail the check. It uses `page` and the default project's
   `dev.proxy` routes, if configured. Results describe this observed page
   state only, not subsequent interactions or later requests. External API
   latency and availability can affect the result. Uncaught page errors fail
   the check. The CLI supplies local CMS helper mocks before the production
   content runs; these do not verify actual CMS behavior. If no AJAX requests
   are observed, the check warns rather than claiming API activity was verified.
6. `test:regression` compares the local dev preview against the configured
   live production URL. If no production URL is configured, the check is
   skipped and does not fail verification. Differences above the default 0.1%
   pixel ratio warn for manual review and do not fail verification.

Set `regression.productionUrl` to the complete HTTP(S) URL of the published
content, including any required query or fragment:

```json
{
  "page": "/?parentUrl=https%3A%2F%2Fwww.sport.cz%2Farticle",
  "regression": {
    "productionUrl": "https://example.com/published-content"
  }
}
```

The browser captures the **entire page** at that URL and compares it with the
local dev preview at `page`; ensure both display comparable content and state.
The live URL is used as written, independently of `page`. HTTP errors,
navigation failures, missing browsers and timeouts fail the check rather than
being treated as a match. Do not put credentials in the URL or configuration.

Every successful regression comparison saves `production.png` (live) and
`development.png` (local) in a new `test-results/visual-regression-*` directory under
the project, and prints its path. It also saves `diff.png` when screenshot
dimensions match. Different dimensions produce a warning and no diff image;
compare the saved screenshots directly. Previous runs are retained, so remove
old results when no longer needed and ignore `test-results/` in version control.
The JavaScript API returns these paths in `artifacts`.

The checks are also available individually as `test:unit`, `test:size`,
`test:e2e`, `test:network`, and `test:regression`. Size, E2E, and network commands build when run alone;
regression starts a dev server and does not require a production build. `verify`
shares its production build between size, E2E, and network checks. Unit tests
use the CLI's Jest, jsdom environment, and CSS mock dependencies; no project Jest
installation is required. Playwright checks use the version installed by the
project or a monorepo ancestor, and its browser must already be installed. E2E tests should be in
`e2e/` by default and can navigate with `page.goto(baseURL)` using Playwright's
`baseURL` fixture.

Verification uses `.cns-static-content.json` at the project root. Every setting
is optional; the defaults above apply. Individual checks can override their
configuration, and the file is never rewritten. For example:

```json
{
  "page": "/?parentUrl=https%3A%2F%2Fwww.sport.cz%2Farticle",
  "sizeLimits": {
    "html": { "soft": 143360, "hard": 286720 },
    "css": { "soft": 40960, "hard": 81920 },
    "js": { "soft": 51200, "hard": 102400 }
  },
  "networkLimits": {
    "imageBytes": { "soft": 51200, "hard": 102400 },
    "ajaxBytes": { "soft": 51200, "hard": 102400 },
    "ajaxCount": { "soft": 3, "hard": 5 },
    "ajaxDurationMs": { "soft": 200, "hard": 500 }
  },
  "build": { "entry": "src/index.html", "outDir": "dist" },
  "unit": { "testEnvironment": "jsdom" },
  "e2e": {
    "testDir": "e2e",
    "testMatch": "**/*.spec.{js,jsx,ts,tsx}",
    "playwright": { "workers": 2 }
  },
  "regression": {
    "productionUrl": "https://example.com/published-content",
    "viewport": { "width": 1280, "height": 720 },
    "maxDiffPixelRatio": 0.001,
    "pixelThreshold": 0.1,
    "waitForSelector": "main",
    "waitMs": 100
  }
}
```

Run all checks from a package or monorepo root with `verify --cwd <path>`;
select another config using `--config <path>`. The JavaScript API exports
`runVerify`, `testUnit`, `testSize`, `testE2e`, `testNetwork`, and `testRegression` from
`@esmj/cns-static-content-cli/verify`.

## Lint source files

Run `esmj-cns-static-content-cli lint` to lint the project's source directory
with the bundled Biome dependency. No HTML entry, Parcel build, clipboard access,
or consumer configuration changes are involved.

- `lint [paths...]` accepts files or directories relative to the project; default: `src`.
- `--cwd <directory>` selects the project directory.
- `--config <path>` explicitly selects a Biome config file or directory, relative to the project.
- `--write` applies safe lint fixes. It does not run the formatter or unsafe fixes.
- `--write --unsafe` also applies Biome's unsafe fixes, which may change behavior.
  Some diagnostics have no automatic fix and still require manual changes.
- `--help` displays help. Biome diagnostics and exit status are returned by the CLI.

Configuration selection: an explicit `--config` wins; otherwise an existing
project or ancestor Biome config is discovered using Biome's native resolution.
If none exists, the bundled [preset](src/biome-preset.json) is used. Existing
configs are not silently merged or rewritten, and invalid configs fail rather
than falling back. The shell's `BIOME_CONFIG_PATH` does not override this selection.

### Extend the baseline in a monorepo

Install this CLI at the monorepo root. In the root Biome configuration, set
`extends` to `["@esmj/cns-static-content-cli/biome.json"]` and add the monorepo's
own settings, rules, globals, and file overrides. This exported preset is included
in the published package. Lint commands run from child packages discover the root
config automatically. For per-package overrides, use Biome's nested configuration
with `"root": false` and `"extends": ["//"]` to inherit the monorepo root.

The JavaScript API is available through `@esmj/cns-static-content-cli/lint`:
`lint({ cwd, paths: ['src'], config, write: false, unsafe: false })` returns
`{ exitCode, stdout, stderr }`. `parseLintArguments` is exported from the same module.

### ESLint and Prettier migration notes

The baseline enables Biome's recommended rules, rejects undeclared variables,
and prohibits console calls except `console.log`, `console.warn`, and `console.error`.
Browser globals and `globalThis` are recognized by Biome; common Jasmine and
Jest globals are declared in the preset.

Formatter settings preserve the requested single JavaScript and JSX quotes and
`bracketSameLine: false`, with two-space indentation. They take effect only when
running Biome's formatter/check command with this configuration: **`lint` does
not check formatting**, unlike the old `prettier/prettier` ESLint rule.

Biome's recommended rules are not an exact copy of `eslint:recommended`, it does
not load ESLint plugins or enforce an ECMAScript 2020 parser ceiling, and its
globals setting does not reproduce ESLint's read-only custom-global flags.
ES2018 validation of production build output remains separate and unchanged.

## Notes

- The CLI owns the browser targets used during the Parcel build, so the consuming app does not need a project-level `browserslist` configuration for this tool.
- Production builds bundle dependencies by default. The CLI's Parcel defaults map
  `@/*` to `share/*` and `@merkur/*` to
  `node_modules/@merkur/*/lib/index.es9.mjs` relative to Parcel's project root
  (typically the monorepo root). Project `package.json` aliases override these
  defaults; dependencies must still be installed.
- CSS nesting is supported by Parcel. CSS custom media is enabled by default;
  set `@parcel/transformer-css.drafts.customMedia` to `false` in the project
  `package.json` to override it. A custom `.parcelrc` controls its own
  transformers and resolvers instead of the CLI defaults.
- Exported HTML and CSS are intentionally self-contained: local images and other media are inlined as `data:` URLs so the final static content keeps working outside its original `dist` folder.
- JavaScript is validated against ES2018 with `es-check` before the final export is accepted.
- Remote scripts are not embedded into the generated static JS; only the local Parcel output and inline built scripts are exported.
