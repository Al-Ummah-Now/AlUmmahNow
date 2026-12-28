/** The path without the version alias and a closing slash. */
export const normalizeApiPath = (path: string) => path.replace(/^\/api\/v\d+(?=\/)/, '/api').replace(/\/+$/, '');
