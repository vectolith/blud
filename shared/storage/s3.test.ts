import { describe, expect, it } from "vitest";
import { objectUrl, type S3Config } from "./s3";

const config: S3Config = {
  accessKeyId: "access-key",
  bucket: "blud-artifacts",
  endpoint: "https://s3.example.test:9000/gateway/",
  forcePathStyle: true,
  region: "auto",
  secretAccessKey: "secret-key",
};

describe("S3 object URL addressing", () => {
  it("uses path-style bucket routing and preserves endpoint prefixes", () => {
    const url = objectUrl(config, "folder/space file.png");

    expect(url.toString()).toBe(
      "https://s3.example.test:9000/gateway/blud-artifacts/folder/space%20file.png",
    );
  });

  it("uses the bucket hostname for virtual-host addressing", () => {
    const url = objectUrl(
      { ...config, forcePathStyle: false },
      "folder/space file.png",
    );

    expect(url.toString()).toBe(
      "https://blud-artifacts.s3.example.test:9000/gateway/folder/space%20file.png",
    );
  });
});
