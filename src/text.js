// Text from registries, manifests and commands is untrusted. Before it is printed, control
// characters (including newlines and terminal escape sequences) and bidirectional
// overrides are replaced, so a package cannot fake lines of the report.

const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const MAX = 500;

/** One printable line: unsafe characters become spaces, and long text is shortened. */
export function cleanText(value, max = MAX) {
  const s = String(value ?? "").replace(UNSAFE, " ").replace(/ {2,}/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}
