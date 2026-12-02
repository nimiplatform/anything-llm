let webTransport;
export function setWebTransport(transport) { webTransport = transport; }
export function workspaceFetch(input, options) {
  if (webTransport && typeof input === "string") {
    const url = new URL(input, window.location.href);
    if (url.origin === location.origin && url.pathname.startsWith("/api/")) return webTransport(input, options);
  }
  return globalThis.fetch(input, options);
}
