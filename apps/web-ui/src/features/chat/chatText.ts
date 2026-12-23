const MAX_CHAT_CHARACTERS = 500;

export function chatLengthError(input: string): string | undefined {
  const text = input.trim();
  if (text.length <= MAX_CHAT_CHARACTERS) return;
  // Each Unicode code point occupies at most two UTF-16 code units.
  if (text.length > MAX_CHAT_CHARACTERS * 2 || Array.from(text).length > MAX_CHAT_CHARACTERS) {
    return `Chat messages can contain up to ${MAX_CHAT_CHARACTERS} characters.`;
  }
}
