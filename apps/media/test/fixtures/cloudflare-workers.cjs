/* global module */
/** The runtime's `cloudflare:workers` module, as far as the Container class needs it (container-host.ts). */
class Base {
	constructor(ctx, env) {
		this.ctx = ctx;
		this.env = env;
	}
}
module.exports = { DurableObject: Base, WorkerEntrypoint: class extends Base {}, env: {} };
