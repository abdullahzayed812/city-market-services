import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import * as http from "http";
import { AddressInfo } from "net";
import { ServiceAuthenticator } from "../service-auth.js";

// A fake token endpoint that hands out tok-1, tok-2, ...
describe("ServiceAuthenticator.invalidate", () => {
  let server: http.Server;
  let url = "";
  let issued = 0;
  before(async () => {
    process.env.LOG_LEVEL = "error";
    server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        issued++;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ access_token: `tok-${issued}`, expires_in: 900, token_type: "Bearer" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/oauth/token`;
  });
  after(() => new Promise<void>((r) => server.close(() => r())));

  test("caches; invalidate() forces exactly one new fetch; invalidate(old) keeps a newer token", async () => {
    const a = new ServiceAuthenticator("id", "secret", url, "Test");
    const t1 = await a.getServiceToken();
    assert.equal(await a.getServiceToken(), t1, "cached");
    a.invalidate();
    const t2 = await a.getServiceToken();
    assert.notEqual(t2, t1);
    assert.equal(await a.getServiceToken(), t2);
    a.invalidate(t1); // stale token named: ignored
    assert.equal(await a.getServiceToken(), t2);
    a.invalidate(t2);
    assert.notEqual(await a.getServiceToken(), t2);
    a.invalidate(); // clears the refresh timer too, so the test process can exit
  });
});
