/**
 * Layer 2: Whitespace Normalization
 *
 * Reduces excessive whitespace without changing semantic meaning.
 *
 * The whitespace a line starts with is kept byte for byte: indentation is
 * meaning in Python, YAML and Makefiles, and edits that quote a line must
 * still match the file it came from.
 */

import { NormalizedMessage } from "../types.js";

export interface WhitespaceResult {
  messages: NormalizedMessage[];
  charsSaved: number;
}

/**
 * Normalize whitespace in a string.
 *
 * - CRLF and CR become LF
 * - Max 2 consecutive newlines
 * - Remove trailing whitespace from lines
 * - Inside a line (after its indentation): runs of spaces become one space,
 *   tabs become 2 spaces
 * - Remove blank lines at the start and end; the first line keeps its indentation
 */
function normalizeWhitespace(content: string): string {
  // Defensive type check - content might be array/object for multimodal messages
  if (!content || typeof content !== "string") return content as string;

  return (
    content
      // Normalize line endings
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      // Max 2 consecutive newlines (preserve paragraph breaks)
      .replace(/\n{3,}/g, "\n\n")
      // Remove trailing whitespace from each line
      .replace(/[ \t]+$/gm, "")
      // Leave the indentation alone; collapse spaces and expand tabs after it
      .replace(
        /^([ \t]*)(.*)$/gm,
        (_line, indent: string, rest: string) =>
          indent + rest.replace(/ {2,}/g, " ").replace(/\t/g, "  "),
      )
      // Drop blank lines at the start and end (trailing whitespace is already gone)
      .replace(/^\n+/, "")
      .replace(/\n+$/, "")
  );
}

/**
 * Apply whitespace normalization to all messages.
 */
export function normalizeMessagesWhitespace(messages: NormalizedMessage[]): WhitespaceResult {
  let charsSaved = 0;

  const result = messages.map((message) => {
    // Only process string content (skip arrays for multimodal messages)
    if (!message.content || typeof message.content !== "string") return message;

    const originalLength = message.content.length;
    const normalizedContent = normalizeWhitespace(message.content);
    charsSaved += originalLength - normalizedContent.length;

    return {
      ...message,
      content: normalizedContent,
    };
  });

  return {
    messages: result,
    charsSaved,
  };
}
