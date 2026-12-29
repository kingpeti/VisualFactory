/** One word of a POSIX shell's line, safe whatever it holds: for a Box's scripts and git's own shell. */
export const sq = (text: string) => `'${String(text).replaceAll("'", `'"'"'`)}'`;
