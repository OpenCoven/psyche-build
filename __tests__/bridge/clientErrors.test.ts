import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CLIENT_ERRORS,
  CLIENT_ERROR_MESSAGE_MAX_CHARS,
  ClientVisibleError,
  boundedClientMessage,
  classifyForHostLog,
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

describe("docs/BRIDGE-SECURITY.md", () => {
  it("lists every fixed error with the code and message the bridge sends", () => {
    const doc = readFileSync(new URL("../../docs/BRIDGE-SECURITY.md", import.meta.url), "utf8");
    for (const error of Object.values(CLIENT_ERRORS)) {
      expect(doc).toContain(`| \`${error.code}\` | \`${error.message}\` |`);
    }
    expect(doc).toContain(`at most ${CLIENT_ERROR_MESSAGE_MAX_CHARS} characters`);
  });
});

describe("classifyForHostLog", () => {
  it("gives the class name and nothing the error carries", () => {
    expect(classifyForHostLog(new TypeError("/private/path and tool output"))).toBe("TypeError");
    expect(classifyForHostLog(new ClientVisibleError("try again"))).toBe("ClientVisibleError");
  });

  it("adds an errno name when there is one", () => {
    const error = Object.assign(new Error("ENOENT: no such file, open '/private/path'"), { code: "ENOENT" });
    expect(classifyForHostLog(error)).toBe("Error, ENOENT");
  });

  it("ignores a name or code that is not a plain identifier", () => {
    const odd = Object.assign(new Error("x"), { code: "/private/path\u001b[31m" });
    odd.name = "Not A Class /private/path";
    expect(classifyForHostLog(odd)).toBe("Error");
    const symbolic = new Error("x");
    (symbolic as { name: unknown }).name = Symbol("name");
    (symbolic as { code?: unknown }).code = 13;
    expect(classifyForHostLog(symbolic)).toBe("Error");
  });

  it("says only that a value is not an Error", () => {
    expect(classifyForHostLog("a thrown string with /private/path")).toBe("non-Error value");
    expect(classifyForHostLog(null)).toBe("non-Error value");
    expect(classifyForHostLog({ message: "/private/path" })).toBe("non-Error value");
  });
});

describe("LAN bridge sources", () => {
  const dir = new URL("../../src/services/bridge/", import.meta.url);
  const sources = readdirSync(dir)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => ({ name, lines: readFileSync(new URL(name, dir), "utf8").split("\n") }));

  it("build no wire error message from a caught value", () => {
    // `message: String(err)`, `message: err.message`, `message: error` and the
    // like. A message for the wire is a constant or goes through
    // boundedClientMessage.
    const forwarded = /message:\s*(String\(|`[^`]*\$\{\s*err|(err|error|e)\b)/;
    const offenders: string[] = [];
    for (const { name, lines } of sources) {
      lines.forEach((line, index) => {
        if (forwarded.test(line)) offenders.push(`${name}:${index + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it("read an error's message only at the places reviewed here", () => {
    // Every `.message` read on a caught or passed-in error, with why its text
    // may go where it goes. A new one fails this test until it is reviewed:
    // either it is host text and must not reach a client, or its wording is
    // fixed in the class that raised it.
    const reviewed = [
      // Host log only; `ws` and Node transport errors.
      "BridgeDaemon.ts|LogService.getInstance().warn(`bridge transport error: ${err.message}`, 'bridge');",
      // Host log only; pre-dates this rule.
      "BridgeDaemon.ts|const message = error instanceof Error ? error.message : String(error);",
      // ClientVisibleError: written for the client, sent bounded.
      "BridgeDaemon.ts|message: boundedClientMessage(err.message, CLIENT_ERRORS.ritualLaunchFailed.message),",
      // MobileControlGatewayError or ClientVisibleError, sent bounded.
      "BridgeDaemon.ts|return boundedClientMessage(error.message, CONTROL_INTERNAL_ERROR_MESSAGE);",
      // MobileInspectionError: fixed wording in mobileInspection.ts.
      "MobileControlGateway.ts|throw new MobileControlGatewayError(error.code, error.message, requestId);",
      // RemoteActionSessionError: fixed wording in remoteActionSessions.ts.
      // (Same source line as the one above; both sites are listed.)
      // A constant from PRE_AUTH_ERRORS, used as the close reason.
      "Session.ts|this.ctx.socket.close(closeCode, error.message);",
    ];
    const found: string[] = [];
    for (const { name, lines } of sources) {
      for (const line of lines) {
        if (/\b(err|error|e|caught)\.message\b/.test(line)) found.push(`${name}|${line.trim()}`);
      }
    }
    expect([...new Set(found)].sort()).toEqual([...reviewed].sort());
    // Two gateway sites share one line of text; both must still be there.
    expect(found.filter((entry) => entry.startsWith("MobileControlGateway.ts|")).length).toBe(2);
  });
});
