/** Text for a LIKE pattern: % and _ are the characters typed, not "anything". */
export const likeText = (value) => String(value ?? "").replace(/[\\%_]/g, "\\$&")
