import { createDevProxyServer, loadDevProxyConfig } from './dev-proxy.mjs';

export async function startMeasurementProxy(projectDir, staticUrl) {
  const routes = await loadDevProxyConfig(projectDir);
  if (!routes.length) return { url: staticUrl, routes, close: async () => {} };
  const targets = new Set();
  for (const route of routes) {
    const url = new URL(route.target);
    const key = `${url.origin}${url.pathname.replace(/\/$/, '')}`;
    if (targets.has(key)) throw new Error('Measurement proxy targets must not be duplicated.');
    targets.add(key);
  }
  const server = createDevProxyServer({ routes, port: 0, parcelPort: Number(new URL(staticUrl).port) });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    routes,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

export async function installMeasurementProxy(page, proxy) {
  if (!proxy.routes.length) return;
  await page.addInitScript(({ origin, routes }) => {
    if (location.origin !== origin) return;
    const mappings = routes.map(({ prefix, target }) => {
      const url = new URL(target);
      return { prefix, origin: url.origin, path: url.pathname.replace(/\/$/, '') };
    }).sort((a, b) => b.path.length - a.path.length);
    const localUrl = (value) => {
      let url;
      try {
        url = new URL(value, location.href);
      } catch {
        return null;
      }
      if (url.username || url.password) return null;
      const route = mappings.find((item) => url.origin === item.origin &&
        (url.pathname === item.path || url.pathname.startsWith(`${item.path}/`)));
      return route ? `${origin}${route.prefix}${url.pathname.slice(route.path.length)}${url.search}${url.hash}` : null;
    };
    const originalFetch = window.fetch;
    window.fetch = function (...args) {
      const [input, init] = args;
      const rewritten = localUrl(input instanceof Request ? input.url : input);
      if (!rewritten) return originalFetch.apply(this, args);
      return originalFetch.call(this, input instanceof Request ? new Request(rewritten, input) : rewritten, init);
    };
    const originalOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      return originalOpen.call(this, method, localUrl(url) ?? url, ...rest);
    };
  }, { origin: proxy.url, routes: proxy.routes });
}
