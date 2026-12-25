import { createHash } from "crypto";
import { describe, expect, it } from "vitest";
import { EMPTY_MD5, md5, md5String } from "../src/utils/md5";

describe("md5", () => {
  it("matches RFC 1321 test vectors", () => {
    expect(md5(new Uint8Array())).toBe(EMPTY_MD5);
    expect(md5String("")).toBe("d41d8cd98f00b204e9800998ecf8427e");
    expect(md5String("a")).toBe("0cc175b9c0f1b6a831c399e269772661");
    expect(md5String("abc")).toBe("900150983cd24fb0d6963f7d28e17f72");
    expect(md5String("message digest")).toBe("f96b697d7cb7938d525a2f31aaf161d0");
    expect(md5String("abcdefghijklmnopqrstuvwxyz")).toBe(
      "c3fcd3d76192e4007dfb496cca67e13b"
    );
    expect(
      md5String(
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
      )
    ).toBe("d174ab98d277d9f5a5611c2c9f419d9f");
    expect(
      md5String(
        "12345678901234567890123456789012345678901234567890123456789012345678901234567890"
      )
    ).toBe("57edf4a22be3c955ac49da2e2107b67a");
  });

  it("hashes UTF-8 Chinese strings correctly", () => {
    const sample = "百度网盘同步 Obsidian";
    const expected = createHash("md5").update(sample, "utf8").digest("hex");
    expect(md5String(sample)).toBe(expected);
  });

  it("hashes binary payloads spanning multiple 64-byte blocks", () => {
    const data = new Uint8Array(200);
    for (let i = 0; i < data.length; i++) {
      data[i] = i % 256;
    }
    const expected = createHash("md5").update(data).digest("hex");
    expect(md5(data)).toBe(expected);
  });
});
