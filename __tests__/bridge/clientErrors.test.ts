import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CLIENT_ERRORS,
  CLIENT_ERROR_MESSAGE_MAX_CHARS,
  boundedClientMessage,
  describeForHostLog,
} from "../../src/services/bridge/clientErrors";

describe("boundedClientMessage", () => {
  it("passes an ordinary message through unchanged", () => {
    expect(boundedClientMessage("id must be a non-empty string", "fallback"))
      .toBe("id must be a non-empty string");
  });

  it("cuts a long message to the limit and marks the cut", () => {
    const bounded = boundedClientMessage("x".repeat(5000), "fallback");
    expect(bounded.length).toBe(CLIENT_ERROR_MESSAGE_MAX_CHARS);
    expect(bounded.endsWith("…")).toBe(true);
  });

  it("does not split a surrogate pair at the cut", () => {
    const bounded = boundedClientMessage("😀".repeat(5000), "fallback");
    expect(bounded.length).toBeLessThanOrEqual(CLIENT_ERROR_MESSAGE_MAX_CHARS);
    // No high surrogate is left without its low half.
    expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(bounded)).toBe(false);
  });

  it("replaces line breaks, escapes and other control characters with spaces", () => {
    expect(boundedClientMessage("first\r\nsecond\u001b[31m\u0000third\u0085\u2028end", "fallback"))
      .toBe("first second [31m third end");
  });

  it("uses the fallback when nothing printable is left", () => {
    expect(boundedClientMessage(" \n\t\u0000 ", "fallback")).toBe("fallback");
    expect(boundedClientMessage("", "fallback")).toBe("fallback");
  });
});

describe("CLIENT_ERRORS", () => {
  it("are fixed, frozen and within the limit", () => {
    expect(Object.isFrozen(CLIENT_ERRORS)).toBe(true);
    for (const error of Object.values(CLIENT_ERRORS)) {
      expect(Object.isFrozen(error)).toBe(true);
      expect(error.message.length).toBeLessThanOrEqual(CLIENT_ERROR_MESSAGE_MAX_CHARS);
      expect(error.message).toBe(boundedClientMessage(error.message, ""));
    }
  });
});

describe("describeForHostLog", () => {
  it("names the error class and keeps its message for the host", () => {
    expect(describeForHostLog(new TypeError("bad thing"))).toBe("TypeError: bad thing");
  });

  it("describes a value that is not an Error by its type alone", () => {
    expect(describeForHostLog("a thrown string")).toBe("non-Error value (string)");
    expect(describeForHostLog(null)).toBe("non-Error value (object)");
  });
});

describe("LAN bridge sources", () => {
  it("build no wire error message from a caught value", () => {
    const dir = new URL("../../src/services/bridge/", import.meta.url);
    // `message: String(err)`, `message: err.message`, `message: error` and the
    // like. A message for the wire is a constant or goes through
    // boundedClientMessage.
    const forwarded = /message:\s*(String\(|`[^`]*\$\{\s*err|(err|error|e)\b)/;
    const offenders: string[] = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".ts")) continue;
      const lines = readFileSync(new URL(name, dir), "utf8").split("\n");
      lines.forEach((line, index) => {
        if (forwarded.test(line)) offenders.push(`${name}:${index + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
