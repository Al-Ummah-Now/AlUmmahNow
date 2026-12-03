import { nodeIo } from './io';
import { main } from './main';

main(process.argv.slice(2), nodeIo).then(
	(code) => {
		process.exitCode = code;
	},
	(error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	},
);
