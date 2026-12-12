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
  it("takes a code for an errno name only when it looks like one", () => {
    const withCode = (code: string) => Object.assign(new Error("x"), { code });
    expect(classifyForHostLog(withCode("ENOENT"))).toBe("Error, ENOENT");
    expect(classifyForHostLog(withCode("ERR_INVALID_ARG_TYPE"))).toBe("Error, ERR_INVALID_ARG_TYPE");
    for (const code of ["SECRET_TOKEN_ABC123", "invalid_action_state", "E", "ENOENT ", "E NOENT", "ERR_"]) {
      expect(classifyForHostLog(withCode(code))).toBe("Error");
    }
  });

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

/** A read of an error's text: `.message`, `.stack`, or a caught value made into a string. */
const READS_ERROR_TEXT =
  /\.(message|stack)\b|String\(\s*(err|error|e|ex|caught|cause|reason|failure)\s*\)|\$\{\s*(err|error|e|ex|caught|cause|reason|failure)\s*\}/;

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

  it("read an error's text only at the places reviewed here", () => {
    // Every read of `.message` or `.stack`, and every caught value turned
    // into a string, whatever the variable is called and whether or not it is
    // cast first. A new one fails this test until it is reviewed: either it
    // is host text and must not reach a client or the log, or its wording is
    // fixed in the class that raised it.
    const reviewed = [
      // Host log only, at warn level: the wording of `ws` and Node transport
      // errors. Stated in docs/BRIDGE-SECURITY.md as outside the rule.
      "BridgeDaemon.ts|LogService.getInstance().warn(`bridge transport error: ${err.message}`, 'bridge');",
      // Not a caught value: one of the listener's enumerated refusal reasons.
      "BridgeDaemon.ts|`bridge refused an unauthenticated connection (${reason}); ${refusedTotal} refused since start`,",
      // BridgeStateError: worded by the bridge, no path. Host log only.
      "BridgeDaemon.ts|let kind = error instanceof BridgeStateError ? error.message : classifyForHostLog(error);",
      // BridgeStateError, by its type: worded by the bridge, no path and no
      // token. Host log at start, and the status line of `:devices`.
      "BridgeDaemon.ts|return `${failure.message}: the device list still holds device tokens as issued, until a write of it succeeds`;",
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
      // BridgeStateError only: worded by the bridge, no path. Shown to the
      // host's user in the status line, never sent to a client.
      "readStateFile.ts|return error instanceof BridgeStateError ? error.message : otherwise;",
      // The decoder's own error. WSSListener catches it and sends a constant.
      "wireProtocol.ts|throw new Error(`wireProtocol: invalid JSON: ${String(e)}`);",
    ];
    const found: string[] = [];
    for (const { name, lines } of sources) {
      for (const line of lines) {
        const code = line.trim();
        if (code.startsWith("*") || code.startsWith("//")) continue;
        if (READS_ERROR_TEXT.test(code)) found.push(`${name}|${code}`);
      }
    }
    expect([...new Set(found)].sort()).toEqual([...reviewed].sort());
    // Two gateway sites share one line of text; both must still be there.
    expect(found.filter((entry) => entry.startsWith("MobileControlGateway.ts|")).length).toBe(2);
  });

  it("catches the shapes a search for a variable name would miss", () => {
    // The pattern above, held to the forms the leak it replaced could take.
    for (const line of [
      "boundedClientMessage((error as Error).message, fallback)",
      "const text = error?.message ?? '';",
      "send(thrown.message)",
      "log(error.stack)",
      "const text = String(error);",
      "const text = `failed: ${err}`;",
    ]) {
      expect(READS_ERROR_TEXT.test(line), line).toBe(true);
    }
  });

  it("give ClientVisibleError a literal message everywhere in src", () => {
    // Its message goes to a client, so it is written where it is thrown and
    // never built from another error or from host state.
    const offenders: string[] = [];
    const visit = (directory: URL) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          visit(new URL(`${entry.name}/`, directory));
        } else if (/\.tsx?$/.test(entry.name)) {
          readFileSync(new URL(entry.name, directory), "utf8").split("\n").forEach((line, index) => {
            for (const use of line.match(/new ClientVisibleError\(.*/g) ?? []) {
              if (!/^new ClientVisibleError\("[^"$\\]*"\)/.test(use)) offenders.push(`${entry.name}:${index + 1}`);
            }
          });
        }
      }
    };
    visit(new URL("../../src/", import.meta.url));
    expect(offenders).toEqual([]);
  });
});
