const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Keep background model metadata refreshes and developer settings out of
// the release suite. HTTP integration tests run against real loopback servers.
for (const workspace of ["server", "collector"]) {
  const dotenv = require.resolve("dotenv", { paths: [path.resolve(workspace)] });
  jest.doMock(dotenv, () => ({ config: () => ({ parsed: {} }) }));
}
const storage = fs.mkdtempSync(path.join(os.tmpdir(), "anythingllm-test-"));
process.env.STORAGE_DIR = storage;
afterAll(() => fs.rmSync(storage, { recursive: true, force: true }));

const fetch = globalThis.fetch;
globalThis.fetch = async (request, options) => {
  const { hostname } = new URL(request.url ?? request);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(hostname)) {
    throw new Error(`External fetch disabled in App tests: ${hostname}`);
  }
  return fetch(request, options);
};
