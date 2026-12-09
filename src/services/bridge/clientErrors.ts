import type { BridgeError } from "./wireProtocol.js";

/**
 * Error text the LAN bridge puts on the wire.
 *
 * A client is told a code and a message the bridge wrote. Text raised by a
 * provider, an executor, the file system or a child process can carry
 * absolute paths and tool output, so it is logged on the host and replaced
 * here by a fixed message. This holds for authenticated clients too: a paired
 * phone has no use for the host's file layout, and the text is shown to its
 * user as is.
 *
 * Peers that have not authenticated get the stricter `PRE_AUTH_ERRORS`.
 */

/** Longest error message the bridge sends, in UTF-16 code units. */
export const CLIENT_ERROR_MESSAGE_MAX_CHARS = 160;

/** Longest error description written to the host's own log. */
const HOST_LOG_DESCRIPTION_MAX_CHARS = 2000;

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
 * Make a message the bridge wrote safe to send: one line, no control
 * characters, at most `CLIENT_ERROR_MESSAGE_MAX_CHARS` long.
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
 * Describe a caught value for the host's own log. Never sent to a client.
 *
 * A value that is not an `Error` is described by its type only: it has no
 * agreed shape, so nothing about its content can be assumed printable.
 */
export function describeForHostLog(error: unknown): string {
  if (!(error instanceof Error)) return `non-Error value (${typeof error})`;
  const oneLine = `${error.name}: ${error.message}`.replace(UNPRINTABLE, " ").trim();
  return clip(oneLine, HOST_LOG_DESCRIPTION_MAX_CHARS);
}
