/** The Arabic help modules have exactly the English module's keys, every value a string. */
export type DeepStringRecord<T> = { [K in keyof T]: T[K] extends string ? string : DeepStringRecord<T[K]> };
