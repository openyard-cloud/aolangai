import fs from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { installFakeSecurity, type FakeSecurity } from "../testing/fake-security.js";
import { deleteKey, keychainService, readKey, saveKey } from "./keychain.js";

const KEY = "sk-test-123";
let fake: FakeSecurity;
const opts = (over: object = {}) => ({ securityPath: fake.securityPath, env: { ...process.env, ...fake.env }, ...over });

beforeAll(() => {
  fake = installFakeSecurity();
});
afterAll(() => fake.cleanup());
beforeEach(() => {
  fs.writeFileSync(fake.store, "{}");
  fs.writeFileSync(fake.log, "");
});

describe("keychain", () => {
  it("the service of an account is aolangai.key.<id>", () => {
    expect(keychainService({ id: "abc" })).toBe("aolangai.key.abc");
  });

  it("saveKey puts the key on stdin of `security -i` only: argv has no key and no -w value", async () => {
    await saveKey("aolangai.key.a1", KEY, opts());
    const [call] = fake.calls();
    expect(fake.calls()).toHaveLength(1);
    expect(call!.argv).toEqual(["-i"]);
    expect(call!.stdin).toContain(KEY);
    expect(call!.stdin).toMatch(/^add-generic-password -U -s "aolangai\.key\.a1" -a aolangai -w "sk-test-123"\n/);
    expect(fake.keys()).toEqual({ "aolangai.key.a1": KEY });
  });

  it("a key with quotes, backslashes, spaces and $ is quoted for the parser and comes back unchanged", async () => {
    const tricky = 'a b"c\\d$e\'f';
    await saveKey("aolangai.key.a1", tricky, opts());
    expect(fake.keys()["aolangai.key.a1"]).toBe(tricky);
    expect(await readKey("aolangai.key.a1", opts())).toBe(tricky);
  });

  it("saveKey refuses an empty key or one with a line break, NUL or any non-ASCII character, without running security and without echoing the key", async () => {
    const msg = "The API key can only contain printable ASCII characters";
    for (const bad of ["a\nb", "a\rb", "a\0b", "a\tb", "aé b", "a😀b", "ключ"]) {
      const e = (await saveKey("aolangai.key.a1", bad, opts()).then(() => undefined, (x: unknown) => x)) as Error;
      expect(e).toBeInstanceOf(Error);
      expect(e.message).toBe(msg);
    }
    for (const empty of ["", "  ", "\n"]) {
      await expect(saveKey("aolangai.key.a1", empty, opts())).rejects.toThrow("Could not save the key to the Keychain");
    }
    expect(fake.calls()).toEqual([]);
  });

  it("saveKey drops whitespace around the key", async () => {
    await saveKey("aolangai.key.a1", `  ${KEY}\n`, opts());
    expect(fake.keys()).toEqual({ "aolangai.key.a1": KEY });
    expect(fake.calls()[0]!.stdin).toMatch(/-w "sk-test-123"\n$/);
  });

  it("readKey runs find-generic-password with -w; the key is only in the answer, not in argv", async () => {
    await saveKey("aolangai.key.a1", KEY, opts());
    expect(await readKey("aolangai.key.a1", opts())).toBe(KEY);
    const read = fake.calls().at(-1)!;
    expect(read.argv).toEqual(["find-generic-password", "-s", "aolangai.key.a1", "-a", "aolangai", "-w"]);
    expect(JSON.stringify(read.argv)).not.toContain(KEY);
  });

  it("readKey: no item is undefined, not an error", async () => {
    expect(await readKey("aolangai.key.none", opts())).toBeUndefined();
  });

  it("readKey: a failing, missing or slow security is undefined, within the limit", async () => {
    await saveKey("aolangai.key.a1", KEY, opts());
    expect(await readKey("aolangai.key.a1", opts({ env: { ...process.env, ...fake.env, FAKE_SECURITY_FAIL: "1" } }))).toBeUndefined();
    expect(await readKey("aolangai.key.a1", opts({ securityPath: "/nonexistent/security" }))).toBeUndefined();
    const t0 = Date.now();
    expect(await readKey("aolangai.key.a1", opts({ env: { ...process.env, ...fake.env, FAKE_SECURITY_DELAY_MS: "5000" }, timeoutMs: 300 }))).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("saveKey rejects with a message that has neither the key nor security's own text; a slow security times out", async () => {
    const failing = opts({ env: { ...process.env, ...fake.env, FAKE_SECURITY_FAIL: "1" } });
    const e = (await saveKey("aolangai.key.a1", KEY, failing).then(() => undefined, (x: unknown) => x)) as Error;
    expect(e).toBeInstanceOf(Error);
    expect(e.message).toBe("Could not save the key to the Keychain");
    expect(String(e.stack)).not.toContain(KEY);
    const slow = opts({ env: { ...process.env, ...fake.env, FAKE_SECURITY_DELAY_MS: "5000" }, timeoutMs: 300 });
    const t0 = Date.now();
    await expect(saveKey("aolangai.key.a1", KEY, slow)).rejects.toThrow("Could not save the key to the Keychain");
    expect(Date.now() - t0).toBeLessThan(3000);
    await expect(saveKey("aolangai.key.a1", KEY, opts({ securityPath: "/nonexistent/security" }))).rejects.toThrow("Could not save the key to the Keychain");
  });

  it("saveKey replaces the key of the service (-U)", async () => {
    await saveKey("aolangai.key.a1", KEY, opts());
    await saveKey("aolangai.key.a1", "sk-test-456", opts());
    expect(fake.keys()).toEqual({ "aolangai.key.a1": "sk-test-456" });
  });

  it("deleteKey removes the item, and is fine when there is none", async () => {
    await saveKey("aolangai.key.a1", KEY, opts());
    await deleteKey("aolangai.key.a1", opts());
    expect(fake.keys()).toEqual({});
    expect(fake.calls().at(-1)!.argv).toEqual(["delete-generic-password", "-s", "aolangai.key.a1", "-a", "aolangai"]);
    await expect(deleteKey("aolangai.key.a1", opts())).resolves.toBeUndefined();
  });

  it("deleteKey rejects with a plain message when security fails", async () => {
    await expect(deleteKey("aolangai.key.a1", opts({ env: { ...process.env, ...fake.env, FAKE_SECURITY_FAIL: "1" } }))).rejects.toThrow("Could not remove the key from the Keychain");
  });

  it("the key is nowhere in argv of any call, and only in stdin of the save", async () => {
    await saveKey("aolangai.key.a1", KEY, opts());
    await readKey("aolangai.key.a1", opts());
    await deleteKey("aolangai.key.a1", opts());
    const calls = fake.calls();
    expect(calls.map((c) => JSON.stringify(c.argv)).join("")).not.toContain(KEY);
    expect(calls.filter((c) => c.stdin.includes(KEY))).toHaveLength(1);
  });
});
