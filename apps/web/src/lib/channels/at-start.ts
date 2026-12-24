/** Our own word for an unnamed person ("someone") where it starts the line; a person's name keeps its spelling. */
export const atStart = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);
