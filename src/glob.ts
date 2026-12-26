/** Minimal glob matcher: ** (any depth), * (within a segment), ? (one char). Paths are POSIX, repo-relative. */
export function globToRegExp(pattern: string): RegExp {
  let p = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (p.endsWith("/")) p += "**";
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === "*") {
      if (p[i + 1] === "*") {
        const followedBySlash = p[i + 2] === "/";
        if (i === 0 || p[i - 1] === "/") {
          if (followedBySlash) {
            re += "(?:.*/)?";
            i += 2;
          } else {
            re += ".*";
            i += 1;
          }
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(c)) {
      re += "\\" + c;
    } else {
      re += c;
    }
  }
  return new RegExp("^" + re + "$");
}

export function matchesAny(file: string, patterns: readonly string[]): string | null {
  const f = file.replace(/\\/g, "/").replace(/^\.\//, "");
  for (const pattern of patterns) {
    if (globToRegExp(pattern).test(f)) return pattern;
    // A bare name like "migrations" should also match the directory itself.
    if (!/[*?]/.test(pattern) && (f === pattern || f.startsWith(pattern.replace(/\/$/, "") + "/"))) return pattern;
  }
  return null;
}
