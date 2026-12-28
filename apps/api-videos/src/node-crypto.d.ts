/** The part of Node's crypto (nodejs_compat) the Worker uses where a hash must be ready inside a synchronous write. */
declare module 'node:crypto' {
	export function createHash(algorithm: 'sha256'): { update(data: string): { digest(encoding: 'base64url'): string } };
}
