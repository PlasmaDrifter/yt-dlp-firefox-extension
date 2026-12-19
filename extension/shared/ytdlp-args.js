// Splits the "Extra yt-dlp arguments" preference into an argv-style list.
// Supports whitespace separation, 'single' and "double" quotes, backslash
// escapes outside quotes, and \" / \\ escapes inside double quotes (preserving
// Windows path backslashes). Nothing here is passed to a shell: the bridge
// validates each token against its own allowlist before running yt-dlp.
// Loaded by both the background page and the popup.
// eslint-disable-next-line no-unused-vars
function splitYtdlpArgs(input) {
  const text = typeof input === 'string' ? input : '';
  const args = [];
  let current = '';
  let inToken = false;
  let quote = null;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === '\\')) {
        current += text[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      current += text[++i];
      inToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current);
        current = '';
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }

  if (quote) {
    return { ok: false, error: `Unclosed ${quote === '"' ? 'double' : 'single'} quote in extra arguments.` };
  }
  if (inToken) args.push(current);
  return { ok: true, args };
}
