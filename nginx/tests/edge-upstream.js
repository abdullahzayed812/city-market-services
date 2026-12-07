// Upstream for the nginx edge tests (run-edge-tests.sh). Never used by the real stack.
//   :3013          the REAL marketing-service app (services/marketing-service/dist), with a fake
//                  database and cache, so its route guards answer exactly as in production,
//                  plus test-only GET <category>/__probe handlers behind those guards
//   other ports    echo stubs for every other upstream nginx routes to: reply {port, url}
// Test-only JWT secrets come from the environment set by run-edge-tests.sh.
const http = require("http");
const path = require("path");

const repo = process.env.REPO_DIR || path.resolve(__dirname, "../..");
const { createApp } = require(path.join(repo, "services/marketing-service/dist/app.js"));

// Fake database: the seeded NORMAL baseline for the app-config read (P1-05), no rules, and a
// row for anything else (the readiness probe's SELECT 1)
const configRow = (appKey) => ({
  app_key: appKey, min_version_android: null, min_version_ios: null, latest_version_android: null,
  latest_version_ios: null, store_url_android: null, store_url_ios: null, emergency_mode: "NONE",
  emergency_reason: null, emergency_block_new_work: 1, emergency_set_by: null, emergency_set_at: null,
  config_version: 1, updated_by: null, created_at: new Date(0), updated_at: new Date(0),
});
const db = {
  getPool: () => ({
    query: async (sql, params = []) => {
      if (/FROM app_experience_rules/.test(sql)) return [[]];
      if (/FROM app_experience_configs WHERE app_key/.test(sql)) return [[configRow(params[0])]];
      return [[{ 1: 1 }]];
    },
  }),
};
const cache = {
  enabled: false,
  getJson: async () => null,
  setJson: async () => false,
  del: async () => false,
  setVersioned: async () => false,
  fenceAndDelete: async () => false,
  ping: async () => {},
  readThrough: async (_k, _t, loader) => loader(),
  close: async () => {},
};
// Test-only probes behind each category's real guard (the production server mounts none):
// a 200 from <category>/__probe proves the request got through nginx AND that guard
const probe = (category) => (req, res) =>
  res.json({ success: true, data: { category, caller: req.service?.clientId ?? null, scope: req.service?.scope ?? null } });
const extraRoutes = {
  public: (r) => r.get("/__probe", probe("public")),
  admin: (r) => r.get("/__probe", probe("admin")),
  internal: (r) => r.get("/__probe", probe("internal")),
};
// EDGE_NO_PROBES=1: the app exactly as server.ts builds it (checks the production surface)
const noProbes = process.env.EDGE_NO_PROBES === "1";
createApp({ db, cache, ...(noProbes ? {} : { extraRoutes }) }).listen(3013, () =>
  console.log(`[edge-upstream] marketing-service app${noProbes ? " (production surface, no probes)" : " (+ test probes)"} on :3013`),
);

const ECHO_PORTS = [80, 3001, 3002, 3003, 3004, 3005, 3006, 3007, 3008, 3009, 3010, 3011, 3012];
for (const port of ECHO_PORTS) {
  http
    .createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ echo: true, port, url: req.url }));
    })
    .listen(port);
}
console.log(`[edge-upstream] echo stubs on ${ECHO_PORTS.join(", ")}`);
