import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchLimited, isBlockedAddress } from "@blud/computer/http.js";

test("isBlockedAddress classifies public vs non-public addresses", () => {
  const blocked = [
    "127.0.0.1",
    "127.53.0.9",
    "10.0.0.5",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "100.127.255.255",
    "0.0.0.0",
    "0.1.2.3",
    "192.0.2.1",
    "198.51.100.1",
    "203.0.113.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fe80::1",
    "febf::ffff",
    "fc00::1",
    "fd12:3456::1",
    "ff02::1",
    "2001:db8::1",
    "100::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "::10.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b:1::1",
    "2002:7f00:1::1",
    "not-an-ip"
  ];
  for (const address of blocked) {
    assert.equal(isBlockedAddress(address), true, address + " should be blocked");
  }

  const allowed = [
    "8.8.8.8",
    "1.1.1.1",
    "93.184.216.34",
    "172.15.0.1",
    "172.32.0.1",
    "100.63.255.255",
    "100.128.0.1",
    "192.169.0.1",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "::ffff:808:808",
    "64:ff9b::808:808"
  ];
  for (const address of allowed) {
    assert.equal(isBlockedAddress(address), false, address + " should be allowed");
  }
});

test("fetchLimited refuses non-public targets before any request", async () => {
  const options = { timeoutMs: 2000, maxBytes: 4096 };
  const refused = [
    "http://127.0.0.1:8081/v1/models",
    "http://[::1]/",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/admin",
    "http://[::ffff:127.0.0.1]/",
    "http://localhost:8080/",
    "http://service.localhost/",
    "https://user:pass@example.com/",
    "ftp://example.com/file",
    "file:///etc/passwd"
  ];
  for (const url of refused) {
    await assert.rejects(fetchLimited(url, options), /non-public|credentials|only http/, url);
  }
  await assert.rejects(fetchLimited("not a url", options), /invalid url/);
});
