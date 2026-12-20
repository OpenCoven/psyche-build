import type { BridgeError } from "./wireProtocol.js";

/**
 * Error text the LAN bridge puts on the wire.
 *
 * A client is told a code and a message the bridge wrote. Text raised by a
 * provider, an executor, the file system or a child process can carry
 * absolute paths and tool output, so it is replaced here by a fixed message
 * and the failure is noted in the host's log by class only. This holds for
 * authenticated clients too: a paired phone has no use for the host's file
 * layout, and the text is shown to its user as is.
 *
 * Peers that have not authenticated get the stricter `PRE_AUTH_ERRORS`.
 */

/** Longest error message the bridge sends, in UTF-16 code units. */
export const CLIENT_ERROR_MESSAGE_MAX_CHARS = 160;

/** The fixed errors an authenticated client receives when the host fails. */
export const CLIENT_ERRORS = Object.freeze({
  /** The frame was not a JSON message with a string `type` and an object `payload`. */
  malformedFrame: Object.freeze({ code: "parse_failed", message: "frame could not be parsed" }),
  /**
   * A v2 handler threw. The code is the one this listener has always used for
   * it; only the message is new.
   */
  requestFailed: Object.freeze({ code: "parse_failed", message: "request could not be handled" }),
  ritualNotPublished: Object.freeze({
    code: "ritual_failed",
    message: "ritual is not published by this host project",
  }),
  ritualSessionEnded: Object.freeze({
    code: "ritual_failed",
    message: "session is no longer authenticated",
  }),
  ritualLaunchFailed: Object.freeze({ code: "ritual_failed", message: "ritual could not be launched" }),
  stateUpdateFailed: Object.freeze({ code: "state_update_failed", message: "state update failed" }),
} satisfies Record<string, BridgeError>);

/** The v3 control answer for a failure the gateway did not classify. */
export const CONTROL_INTERNAL_ERROR_MESSAGE = "control request failed";

// C0 and C1 controls, DEL, and the Unicode line and paragraph separators.
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars - 1;
  // Never end on the first half of a surrogate pair.
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
  return `${text.slice(0, end)}…`;
}

/**
 * Make a message the bridge wrote safe to send: one line, control characters
 * replaced by spaces, at most `CLIENT_ERROR_MESSAGE_MAX_CHARS` long.
 *
 * This is for messages whose wording is the bridge's own but which name
 * something the client sent, such as an unknown command or field. It is not a
 * way to forward a host error; those get a fixed message instead.
 */
export function boundedClientMessage(message: string, fallback: string): string {
  const oneLine = message.replace(UNPRINTABLE, " ").replace(/ {2,}/g, " ").trim();
  if (oneLine.length === 0) return fallback;
  return clip(oneLine, CLIENT_ERROR_MESSAGE_MAX_CHARS);
}

/**
 * An error whose message was written for the person holding the client.
 *
 * Host code that the bridge calls, such as a ritual launcher, throws this
 * when it has something to tell that person: "not ready yet, try again". The
 * bridge sends the message, cut by `boundedClientMessage`. Any other error is
 * answered with a fixed message. Never build one from a caught error's text.
 */
export class ClientVisibleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClientVisibleError";
  }
}

const CLASS_NAME = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
/** `ENOENT`, `EACCES`… and Node's `ERR_…` codes. Not any upper-case string. */
const ERRNO_NAME = /^(E[A-Z0-9]{1,31}|ERR_[A-Z0-9_]{1,28})$/;

/**
 * Classify a caught value for the host's own log: the error's class name and,
 * if it has one, its errno name. Nothing else it carries.
 *
 * Both are checked for shape, not against a list: a name of up to 40 letters
 * and digits, and a code that looks like an errno or a Node error code. An
 * error whose author put something else in those two fields in that shape
 * would have it logged.
 *
 * A message or a stack from a provider can hold private paths and tool
 * output, and the log is shown in the cockpit and can be copied out of it. So
 * the log records that a failure happened and what kind, and the component
 * that failed remains the place to see why.
 */
export function classifyForHostLog(error: unknown): string {
  if (!(error instanceof Error)) return "non-Error value";
  const name: unknown = error.name;
  const code: unknown = (error as NodeJS.ErrnoException).code;
  const className = typeof name === "string" && CLASS_NAME.test(name) ? name : "Error";
  return typeof code === "string" && ERRNO_NAME.test(code) ? `${className}, ${code}` : className;
}
