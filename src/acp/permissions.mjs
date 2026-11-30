import { sanitizeUntrustedText } from "../term/unicode.mjs";

const PERMISSION_COMMAND_FIELDS = ["CommandLine", "command", "cmd"];

function permissionCommand(input) {
  if (!input || typeof input !== "object") return null;
  for (const key of PERMISSION_COMMAND_FIELDS) {
    if (typeof input[key] === "string") return input[key];
  }
  return null;
}

const NEGATIVE_OPTION_RE = /\b(?:don'?t|not|dis|reject|deny|cancel|refuse|never)\b/i;
const POSITIVE_OPTION_RE = /\b(?:allow|approve|yes|permit)\b/i;

/**
 * Selects the least-persistent allow option for session-level bypass mode.
 * Prefers `allow_once` over `allow_always` and guards keyword matching against
 * negative phrases such as "Don't allow".
 */
export function selectBypassAllowOption(options) {
  if (!Array.isArray(options) || options.length === 0) return null;

  const allowOnce = options.find((option) => option && option.kind === "allow_once");
  if (allowOnce) return allowOnce;

  const allowAlways = options.find((option) => option && option.kind === "allow_always");
  if (allowAlways) return allowAlways;

  return (
    options.find((option) => {
      if (!option) return false;
      const text = `${option.optionId || ""} ${option.name || ""}`;
      if (NEGATIVE_OPTION_RE.test(text)) return false;
      return POSITIVE_OPTION_RE.test(text);
    }) || null
  );
}

/**
 * Answers a permission request with the agent's selected allow option.
 * Returns false when no safe allow-like option is offered.
 */
export function autoApprovePermission(req) {
  const options = req?.params?.options;
  const allowOption = selectBypassAllowOption(options);
  if (!allowOption) return false;
  req.selectOption(allowOption.optionId);
  return true;
}

export function summarizeRawInput(rawInput) {
  if (!rawInput) return "";
  if (typeof rawInput === "string") return sanitizeUntrustedText(rawInput).slice(0, 300);
  if (typeof rawInput === "object") {
    const command = permissionCommand(rawInput);
    if (command !== null) return sanitizeUntrustedText(`$ ${command}`);
    if (typeof rawInput.Path === "string") return sanitizeUntrustedText(rawInput.Path);
    if (typeof rawInput.path === "string") return sanitizeUntrustedText(rawInput.path);
    try {
      return sanitizeUntrustedText(JSON.stringify(rawInput)).slice(0, 300);
    } catch {
      return "";
    }
  }
  return "";
}

// This is the display model used by both the terminal and Pocket. Decisions
// still go through the original pending ACP request and its option IDs.
export function permissionView(params = {}, toolInputSummary = "") {
  const rawInput = params.toolCall?.rawInput;
  const explicit = rawInput && typeof rawInput === "object" &&
    !Array.isArray(rawInput) && Object.keys(rawInput).length === 0 ? "" : summarizeRawInput(rawInput);
  return {
    title: sanitizeUntrustedText(params.title) || sanitizeUntrustedText(params.toolCall?.title) || "Permission required",
    description: sanitizeUntrustedText(params.description),
    detail: explicit || sanitizeUntrustedText(toolInputSummary),
    options: (Array.isArray(params.options) ? params.options : []).map(opt => ({
      id: opt?.optionId,
      name: sanitizeUntrustedText(opt?.name) || sanitizeUntrustedText(opt?.optionId) || "Option",
      kind: opt?.kind == null ? opt?.kind : sanitizeUntrustedText(opt.kind),
    })),
    cancelLabel: "Cancel",
  };
}

export function permissionToolCallId(params) {
  return params?.toolCall?.toolCallId || params?.subject?.toolCall?.toolCallId;
}
