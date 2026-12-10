import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import { build } from './build.mjs';
import { installMeasurementProxy, startMeasurementProxy } from './measurement-proxy.mjs';
import { normalizeProjectPage } from './project-page.mjs';

const require = createRequire(import.meta.url);

const DEFAULT_CONFIG = {
  page: '/',
  build: {},
  sizeLimits: {
    html: { soft: 140 * 1024, hard: 280 * 1024 },
    css: { soft: 40 * 1024, hard: 80 * 1024 },
    js: { soft: 50 * 1024, hard: 100 * 1024 },
  },
  networkLimits: {
    imageBytes: { soft: 50 * 1024, hard: 100 * 1024 },
    ajaxBytes: { soft: 50 * 1024, hard: 100 * 1024 },
    ajaxCount: { soft: 3, hard: 5 },
    ajaxDurationMs: { soft: 200, hard: 500 },
  },
  unit: {},
  e2e: { testDir: 'e2e', testMatch: '**/*.spec.{js,jsx,ts,tsx}' },
  regression: { maxDiffPixelRatio: 0.001, port: 0 },
};

const FILE_MAPPER = String.raw`\.(jpg|jpeg|png|gif|eot|otf|webp|svg|ttf|woff|woff2|mp4|webm|wav|mp3|m4a|aac|oga)$`;
const STYLE_MAPPER = String.raw`\.(css|less|scss|sass)$`;
const ALIAS_MAPPER = '^@/(.*)$';

export function parseVerifyArguments(argv) {
  const options = { cwd: process.cwd(), config: undefined, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--cwd' || arg === '--config') {
      const value = argv[index + 1];
      if (!value?.trim() || value.startsWith('-')) throw new Error(`Missing value for ${arg}`);
      options[arg === '--cwd' ? 'cwd' : 'config'] = value;
      index += 1;
    } else {
      throw new Error(`Unknown verify option: ${arg}`);
    }
  }
  return options;
}

export async function loadVerifyConfig(cwd, configPath) {
  const projectDir = path.resolve(cwd);
  const resolvedPath = configPath
    ? path.resolve(projectDir, configPath)
    : path.join(projectDir, '.cns-static-content.json');
  let content;
  try {
    content = await fs.readFile(resolvedPath, 'utf8');
  } catch (error) {
    if (!configPath && error.code === 'ENOENT') return structuredClone(DEFAULT_CONFIG);
    if (error.code === 'ENOENT') throw new Error(`Verify config not found: ${resolvedPath}`);
    throw error;
  }

  let projectConfig;
  try {
    projectConfig = JSON.parse(content);
  } catch (error) {
    throw new Error(`Invalid verify config ${resolvedPath}: ${error.message}`);
  }
  if (!projectConfig || Array.isArray(projectConfig) || typeof projectConfig !== 'object') {
    throw new Error('Verify config must contain a JSON object.');
  }
  const config = {
    ...DEFAULT_CONFIG,
    ...projectConfig,
    build: { ...DEFAULT_CONFIG.build, ...projectConfig.build },
    sizeLimits: { ...DEFAULT_CONFIG.sizeLimits, ...projectConfig.sizeLimits },
    networkLimits: { ...DEFAULT_CONFIG.networkLimits, ...projectConfig.networkLimits },
    unit: { ...DEFAULT_CONFIG.unit, ...projectConfig.unit },
    e2e: { ...DEFAULT_CONFIG.e2e, ...projectConfig.e2e },
    regression: { ...DEFAULT_CONFIG.regression, ...projectConfig.regression },
  };
  validateSizeLimits(config.sizeLimits);
  validateNetworkLimits(config.networkLimits);
  validatePixelRatio(config.regression.maxDiffPixelRatio);
  validateProductionUrl(config.regression.productionUrl);
  config.page = normalizeProjectPage(config.page);
  return config;
}

function validateNetworkLimits(limits) {
  for (const name of ['imageBytes', 'ajaxBytes', 'ajaxCount', 'ajaxDurationMs']) {
    const limit = limits?.[name];
    if (!limit || !Number.isSafeInteger(limit.soft) || !Number.isSafeInteger(limit.hard) || limit.soft < 0 || limit.hard < limit.soft) {
      throw new Error(`networkLimits.${name} must define non-negative integer soft and hard limits, with hard >= soft.`);
    }
  }
}

function validateSizeLimits(sizeLimits) {
  for (const artifact of ['html', 'css', 'js']) {
    const limit = sizeLimits?.[artifact];
    if (!limit || !Number.isSafeInteger(limit.soft) || !Number.isSafeInteger(limit.hard) || limit.soft < 0 || limit.hard < limit.soft) {
      throw new Error(`sizeLimits.${artifact} must define non-negative integer soft and hard byte limits, with hard >= soft.`);
    }
  }
}

function validatePixelRatio(ratio) {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    throw new Error('regression.maxDiffPixelRatio must be a number from 0 to 1.');
  }
}

function validateProductionUrl(value) {
  if (value === undefined) return;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('regression.productionUrl must be an absolute HTTP(S) URL.');
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('regression.productionUrl must be an absolute HTTP(S) URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('regression.productionUrl must be an HTTP(S) URL without credentials.');
  }
}

async function getBuiltResult(cwd, config, existingResult) {
  if (existingResult) return existingResult;
  return build({ cwd, ...config.build, ...(config.page === undefined ? {} : { page: config.page }), clipboard: false });
}

export async function testSize({ cwd = process.cwd(), config, builtResult } = {}) {
  const verifyConfig = config ?? await loadVerifyConfig(cwd);
  validateSizeLimits(verifyConfig.sizeLimits);
  const result = await getBuiltResult(cwd, verifyConfig, builtResult);
  const measurements = {};
  const warnings = [];
  const failures = [];
  for (const artifact of ['html', 'css', 'js']) {
    const bytes = (await fs.stat(result.outputs[artifact])).size;
    const { soft, hard } = verifyConfig.sizeLimits[artifact];
    measurements[artifact] = { bytes, soft, hard };
    const label = `${artifact.toUpperCase()} ${formatBytes(bytes)} (soft ${formatBytes(soft)}, hard ${formatBytes(hard)})`;
    if (bytes > hard) failures.push(`${label}: exceeds hard size limit`);
    else if (bytes > soft) warnings.push(`${label}: exceeds soft size limit`);
  }
  return { measurements, warnings, failures };
}

function formatBytes(bytes) {
  return `${bytes.toLocaleString('en-US')} B`;
}

function resolveProjectEntry(projectDir, candidates, displayName) {
  const projectRequire = createRequire(path.join(projectDir, 'package.json'));
  for (const candidate of candidates) {
    try {
      return projectRequire.resolve(candidate);
    } catch {
      // Try the next supported package entry point.
    }
  }
  throw new Error(`${displayName} is required by this check but was not found from ${projectDir}. Install it in the project or a monorepo ancestor.`);
}

function resolveProjectPlaywrightBin(projectDir) {
  const projectRequire = createRequire(path.join(projectDir, 'package.json'));
  const packagePath = resolveProjectEntry(projectDir, ['playwright/package.json', '@playwright/test/package.json'], 'Playwright');
  const manifest = projectRequire(packagePath);
  const bin = typeof manifest.bin === 'string'
    ? manifest.bin
    : manifest.bin?.playwright ?? manifest.bin?.['playwright-test'];
  if (typeof bin !== 'string' || !bin) throw new Error(`Playwright package ${packagePath} does not declare a CLI executable.`);
  return path.resolve(path.dirname(packagePath), bin);
}

function runNodeScript(scriptPath, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], { cwd, stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (signal) reject(new Error(`${path.basename(scriptPath)} was terminated by ${signal}.`));
      else resolve(code ?? 1);
    });
  });
}

async function withTemporaryConfig(contents, callback, suffix = '.json') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cns-verify-'));
  const configPath = path.join(directory, `config${suffix}`);
  try {
    await fs.writeFile(configPath, contents);
    return await callback(configPath);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

export async function testUnit({ cwd = process.cwd(), config } = {}) {
  const projectDir = path.resolve(cwd);
  const verifyConfig = config ?? await loadVerifyConfig(projectDir);
  const jestPath = fileURLToPath(new URL('./jest-runner.mjs', import.meta.url));
  const jestConfig = createJestConfig(projectDir, verifyConfig.unit);
  return withTemporaryConfig(JSON.stringify(jestConfig, null, 2), (configPath) =>
    runNodeScript(jestPath, ['--config', configPath, '--runInBand'], projectDir));
}

export function createJestConfig(projectDir, overrides = {}) {
  const testEnvironment = overrides.testEnvironment;
  return {
    rootDir: projectDir,
    modulePaths: [projectDir],
    testRegex: '(/__tests__/).*Spec\\.jsx?$',
    moduleNameMapper: {
      [FILE_MAPPER]: '<rootDir>/__mocks__/fileMock.js',
      [STYLE_MAPPER]: require.resolve('identity-obj-proxy'),
      [ALIAS_MAPPER]: '<rootDir>/share/$1',
    },
    ...overrides,
    ...(testEnvironment === 'jsdom' || testEnvironment === 'jest-environment-jsdom'
      ? { testEnvironment: require.resolve('jest-environment-jsdom') }
      : {}),
  };
}

function contentType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  return ({
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
    '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  })[extension] ?? 'application/octet-stream';
}

export async function startStaticServer(rootDirectory, { port = 0, indexFile = 'index.html', page = '/' } = {}) {
  const root = path.resolve(rootDirectory);
  const pagePath = new URL(normalizeProjectPage(page), 'http://localhost').pathname;
  const server = http.createServer(async (request, response) => {
    try {
      const requestPath = request.url.startsWith('http://') || request.url.startsWith('https://')
        ? new URL(request.url).pathname
        : request.url.split('?')[0];
      const urlPath = decodeURIComponent(requestPath);
      const relativePath = requestPath === '/' || requestPath === pagePath ? indexFile : urlPath.replace(/^\/+/, '');
      const target = path.resolve(root, relativePath);
      if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
        response.writeHead(403).end('Forbidden');
        return;
      }
      const data = await fs.readFile(target);
      response.writeHead(200, { 'content-type': contentType(target), 'content-length': data.length });
      response.end(data);
    } catch {
      response.writeHead(404).end('Not found');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

async function withBuiltServer(cwd, verifyConfig, builtResult, callback, indexFile) {
  const result = await getBuiltResult(cwd, verifyConfig, builtResult);
  const server = await startStaticServer(path.dirname(result.outputs.html), {
    indexFile: indexFile ?? path.basename(result.outputs.html),
    page: verifyConfig.page,
  });
  try {
    return await callback(server.url, result);
  } finally {
    await server.close();
  }
}

export async function testE2e({ cwd = process.cwd(), config, builtResult } = {}) {
  const projectDir = path.resolve(cwd);
  const verifyConfig = config ?? await loadVerifyConfig(projectDir);
  const playwrightPath = resolveProjectPlaywrightBin(projectDir);
  return withBuiltServer(projectDir, verifyConfig, builtResult, async (url) => {
    const e2e = verifyConfig.e2e;
    const playwrightConfig = {
      testDir: path.resolve(projectDir, e2e.testDir),
      testMatch: e2e.testMatch,
      ...e2e.playwright,
      use: { baseURL: `${url}${normalizeProjectPage(verifyConfig.page)}`, ...e2e.use, ...e2e.playwright?.use },
    };
    return withTemporaryConfig(`module.exports = ${JSON.stringify(playwrightConfig, null, 2)};\n`,
      (configPath) => runNodeScript(playwrightPath, ['test', '--config', configPath], projectDir), '.cjs');
  });
}

async function waitForServer(url, child, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Parcel dev server exited early with code ${child.exitCode}.`);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for Parcel dev server at ${url}${lastError ? `: ${lastError.message}` : ''}`);
}

async function startParcelServer(projectDir, entry, port) {
  const parcelPath = fileURLToPath(new URL('./parcel-serve.mjs', import.meta.url));
  const devOutDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cns-regression-dev-'));
  const child = spawn(process.execPath, [parcelPath, `./${entry}`, devOutDir, String(port), '127.0.0.1', '/', 'false'], {
    cwd: projectDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  const url = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        const timeout = setTimeout(() => child.kill('SIGKILL'), 3000);
        timeout.unref();
        child.once('close', () => {
          clearTimeout(timeout);
          resolve();
        });
        child.kill('SIGTERM');
      });
    }
    await fs.rm(devOutDir, { recursive: true, force: true });
  };
  try {
    await waitForServer(url, child);
  } catch (error) {
    await stop();
    throw new Error(`${error.message}\n${logs.trim()}`);
  }
  return { url, stop };
}

async function findAvailablePort() {
  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function loadProjectPlaywright(projectDir) {
  const entry = resolveProjectEntry(projectDir, ['playwright', '@playwright/test'], 'Playwright');
  const playwright = await import(pathToFileURL(entry).href);
  const chromium = playwright.chromium ?? playwright.default?.chromium;
  if (!chromium) throw new Error(`Playwright entry ${entry} does not export chromium.`);
  return { chromium };
}

function resourceLabel(request) {
  const url = new URL(request.url());
  return `${url.origin}${url.pathname}`;
}

function checkNetworkLimit(value, limit, label, unit, warnings, failures) {
  const description = `${label}: ${value}${unit} (soft ${limit.soft}${unit}, hard ${limit.hard}${unit})`;
  if (value > limit.hard) failures.push(`${description}: exceeds hard limit`);
  else if (value > limit.soft) warnings.push(`${description}: exceeds soft limit`);
}

async function inlineImageUrls(page) {
  const urls = new Set();
  for (const frame of page.frames()) {
    const found = await frame.evaluate(() => {
      const images = new Set();
      const add = (value) => {
        if (typeof value === 'string' && /^data:image\//i.test(value)) images.add(value);
      };
      for (const element of document.querySelectorAll('*')) {
        if (element instanceof HTMLImageElement) add(element.currentSrc || element.src);
        if (element instanceof SVGImageElement) add(element.href.baseVal);
        if (element instanceof HTMLVideoElement) add(element.poster);
        for (const pseudo of [null, '::before', '::after']) {
          const style = getComputedStyle(element, pseudo);
          for (const property of ['background-image', 'border-image-source', 'list-style-image', 'mask-image', 'content']) {
            for (const match of style.getPropertyValue(property).matchAll(/url\((?:"([^"]*)"|'([^']*)'|([^)]*))\)/g)) {
              add(match[1] ?? match[2] ?? match[3]?.trim());
            }
          }
        }
      }
      return [...images];
    });
    for (const url of found) urls.add(url);
  }
  return urls;
}

export async function testNetwork({ cwd = process.cwd(), config, builtResult } = {}) {
  const projectDir = path.resolve(cwd);
  const verifyConfig = config ?? await loadVerifyConfig(projectDir);
  validateNetworkLimits(verifyConfig.networkLimits);
  return withBuiltServer(projectDir, verifyConfig, builtResult, async (staticUrl) => {
    const proxy = await startMeasurementProxy(projectDir, staticUrl);
    try {
      const { chromium } = await loadProjectPlaywright(projectDir);
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage();
        const mockSource = await fs.readFile(new URL('./mock.mjs', import.meta.url), 'utf8');
        await page.addInitScript({ content: `{
          if (globalThis.location.origin === ${JSON.stringify(proxy.url)}) {
            const process = { env: { NODE_ENV: 'development' } };
            const window = new Proxy(globalThis, {
              set(target, key, value) {
                if (!(key in target)) return Reflect.set(target, key, value);
                return true;
              }
            });
            ${mockSource}
          }
        }` });
        await installMeasurementProxy(page, proxy);
        const active = new Map();
        const pending = [];
        const measurements = { ajaxCount: 0, images: [], ajax: [] };
        const warnings = [];
        const failures = [];
        page.on('pageerror', (error) => failures.push(`Uncaught page error: ${error.message}`));
        page.on('request', (request) => {
          const type = request.resourceType();
          if (!['image', 'xhr', 'fetch'].includes(type)) return;
          active.set(request, type);
          if (type !== 'image') measurements.ajaxCount += 1;
        });
        page.on('requestfailed', (request) => {
          if (!active.has(request)) return;
          active.delete(request);
          failures.push(`Network request failed: ${resourceLabel(request)} (${request.failure()?.errorText ?? 'unknown error'})`);
        });
        page.on('requestfinished', (request) => {
          const type = active.get(request);
          if (!type) return;
          active.delete(request);
          pending.push((async () => {
            const response = await request.response();
            if (!response) throw new Error(`No response for ${resourceLabel(request)}.`);
            const label = resourceLabel(request);
            if (response.status() >= 400) failures.push(`Network request returned HTTP ${response.status()}: ${label}`);
            const redirect = response.status() >= 300 && response.status() < 400;
            const bytes = redirect ? 0 : (await response.body()).length;
            if (type === 'image') {
              measurements.images.push({ url: label, bytes });
              checkNetworkLimit(bytes, verifyConfig.networkLimits.imageBytes, `Image ${label}`, ' B', warnings, failures);
            } else {
              const durationMs = request.timing().responseEnd;
              if (!Number.isFinite(durationMs) || durationMs < 0) throw new Error(`Response duration unavailable for ${label}.`);
              measurements.ajax.push({ url: label, bytes, durationMs });
              checkNetworkLimit(bytes, verifyConfig.networkLimits.ajaxBytes, `AJAX response ${label}`, ' B', warnings, failures);
              checkNetworkLimit(durationMs, verifyConfig.networkLimits.ajaxDurationMs, `AJAX duration ${label}`, ' ms', warnings, failures);
            }
          })().catch((error) => {
            failures.push(`Unable to measure ${resourceLabel(request)}: ${error.message}`);
          }));
        });
        const response = await page.goto(`${proxy.url}${normalizeProjectPage(verifyConfig.page)}`, { waitUntil: 'load', timeout: 30000 });
        if (!response?.ok()) throw new Error(`Network check page returned ${response ? `HTTP ${response.status()}` : 'no HTTP response'}.`);
        await page.waitForTimeout(5000);
        page.removeAllListeners('request');
        page.removeAllListeners('requestfailed');
        page.removeAllListeners('requestfinished');
        for (const request of active.keys()) failures.push(`Network request did not finish within the observation window: ${resourceLabel(request)}`);
        await Promise.all(pending);
        for (const [index, inlineUrl] of [...await inlineImageUrls(page)].entries()) {
          const label = `Inline image ${index + 1}`;
          const bytes = (await (await fetch(inlineUrl)).arrayBuffer()).byteLength;
          measurements.images.push({ url: label, bytes });
          checkNetworkLimit(bytes, verifyConfig.networkLimits.imageBytes, label, ' B', warnings, failures);
        }
        checkNetworkLimit(measurements.ajaxCount, verifyConfig.networkLimits.ajaxCount, 'AJAX requests', '', warnings, failures);
        if (measurements.ajaxCount === 0) warnings.push('No AJAX requests observed; API activity was not verified.');
        return { measurements, warnings, failures };
      } finally {
        await browser.close();
      }
    } finally {
      await proxy.close();
    }
  });
}

async function takeScreenshot(browser, url, regressionConfig) {
  const page = await browser.newPage({ viewport: regressionConfig.viewport ?? { width: 1280, height: 720 } });
  try {
    const response = await page.goto(url, { waitUntil: 'networkidle', timeout: regressionConfig.timeout ?? 30000 });
    if (!response?.ok()) {
      throw new Error(`Regression page returned ${response ? `HTTP ${response.status()}` : 'no HTTP response'}.`);
    }
    if (regressionConfig.waitForSelector) await page.locator(regressionConfig.waitForSelector).waitFor();
    if (regressionConfig.waitMs) await page.waitForTimeout(regressionConfig.waitMs);
    return await page.screenshot({ animations: 'disabled', caret: 'hide', fullPage: true });
  } finally {
    await page.close();
  }
}

export async function testRegression({ cwd = process.cwd(), config } = {}) {
  const projectDir = path.resolve(cwd);
  const verifyConfig = config ?? await loadVerifyConfig(projectDir);
  const productionUrl = verifyConfig.regression.productionUrl;
  validateProductionUrl(productionUrl);
  if (productionUrl === undefined) return { skipped: 'production URL not configured', warnings: [] };
  validatePixelRatio(verifyConfig.regression.maxDiffPixelRatio);
  const devPort = verifyConfig.regression.port || await findAvailablePort();
  const devServer = await startParcelServer(projectDir, verifyConfig.build?.entry ?? 'src/index.html', devPort);
  try {
    const { chromium } = await loadProjectPlaywright(projectDir);
    const browser = await chromium.launch({ headless: true });
    try {
      const productionBuffer = await takeScreenshot(browser, productionUrl, verifyConfig.regression);
      const developmentBuffer = await takeScreenshot(browser, `${devServer.url}${normalizeProjectPage(verifyConfig.page)}`, verifyConfig.regression);
      const resultsDir = path.join(projectDir, 'test-results');
      await fs.mkdir(resultsDir, { recursive: true });
      const directory = await fs.mkdtemp(path.join(resultsDir, 'visual-regression-'));
      const artifacts = {
        directory,
        production: path.join(directory, 'production.png'),
        development: path.join(directory, 'development.png'),
      };
      await Promise.all([
        fs.writeFile(artifacts.production, productionBuffer),
        fs.writeFile(artifacts.development, developmentBuffer),
      ]);
      const production = PNG.sync.read(productionBuffer);
      const development = PNG.sync.read(developmentBuffer);
      if (production.width !== development.width || production.height !== development.height) {
        return {
          warnings: [`Regression screenshots have different dimensions (production ${production.width}x${production.height}, dev ${development.width}x${development.height}); compare screenshots in ${directory}.`],
          diffRatio: 1,
          artifacts,
        };
      }
      const diffImage = new PNG({ width: production.width, height: production.height });
      const diff = pixelmatch(production.data, development.data, diffImage.data, production.width, production.height, {
        threshold: verifyConfig.regression.pixelThreshold ?? 0.1,
        includeAA: false,
      });
      artifacts.diff = path.join(directory, 'diff.png');
      await fs.writeFile(artifacts.diff, PNG.sync.write(diffImage));
      const pixelCount = production.width * production.height;
      const diffRatio = diff / pixelCount;
      const warnings = diffRatio > verifyConfig.regression.maxDiffPixelRatio
        ? [`Production/dev visual difference: ${diff} of ${pixelCount} pixels (${(diffRatio * 100).toFixed(3)}%), over allowed ${(verifyConfig.regression.maxDiffPixelRatio * 100).toFixed(3)}%. Compare screenshots in ${directory}.`]
        : [];
      return { diff, diffRatio, warnings, artifacts };
    } finally {
      await browser.close();
    }
  } finally {
    await devServer.stop();
  }
}

export async function runVerify({ cwd = process.cwd(), config: configPath } = {}) {
  const projectDir = path.resolve(cwd);
  const config = await loadVerifyConfig(projectDir, configPath);
  const checks = [];
  let builtResult;
  const unitExit = await testUnit({ cwd: projectDir, config }).catch((error) => {
    checks.push({ name: 'test:unit', error: error.message });
    return null;
  });
  if (unitExit !== null) checks.push({ name: 'test:unit', exitCode: unitExit });

  try {
    builtResult = await getBuiltResult(projectDir, config);
    checks.push({ name: 'build', exitCode: 0 });
  } catch (error) {
    checks.push({ name: 'build', error: error.message });
  }
  if (builtResult) {
    const size = await testSize({ cwd: projectDir, config, builtResult }).catch((error) => ({ error: error.message }));
    checks.push({ name: 'test:size', ...size });
    const e2e = await testE2e({ cwd: projectDir, config, builtResult }).catch((error) => ({ error: error.message }));
    checks.push({ name: 'test:e2e', ...(typeof e2e === 'number' ? { exitCode: e2e } : e2e) });
    const network = await testNetwork({ cwd: projectDir, config, builtResult }).catch((error) => ({ error: error.message }));
    checks.push({ name: 'test:network', ...network });
  } else {
    for (const name of ['test:size', 'test:e2e', 'test:network']) checks.push({ name, skipped: 'production build failed' });
  }
  const regression = await testRegression({ cwd: projectDir, config }).catch((error) => ({ error: error.message }));
  checks.push({ name: 'test:regression', ...regression });
  return { checks, exitCode: checks.some((check) => check.error || check.exitCode > 0 || check.failures?.length) ? 1 : 0 };
}

export const verifyDefaults = DEFAULT_CONFIG;
