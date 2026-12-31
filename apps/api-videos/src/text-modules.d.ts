/** A .txt file is uploaded as a text module (a default rule of wrangler): its default export is the whole text. */
declare module '*.txt' {
	const text: string;
	export default text;
}
