/**
 * A picture as a few dots of colour, for one that a person blurred (picture-check.ts): apps and pages draw it at the size of
 * the picture, where it is a soft blur. Made with Cloudflare's Images binding, as the check's container needs minutes to start.
 */

/** Its longer side: 2 or 3 dots across a person who fills half of it, as in a blurred video */
export const TINY_SIDE = 8;

/** The part of the Images binding used here (workers-types ImagesBinding) */
interface ImagesLike {
	info(stream: ReadableStream<Uint8Array>): Promise<{ width?: number; height?: number }>;
	input(stream: ReadableStream<Uint8Array>): { transform(options: Record<string, unknown>): { output(options: { format: string; quality?: number; anim?: boolean }): Promise<{ image(): ReadableStream<Uint8Array> }> } };
}
export interface TinyPictureEnv {
	IMAGES?: unknown;
}

const streamOf = (bytes: ArrayBuffer) => new Response(bytes).body as ReadableStream<Uint8Array>;

/** Null: this environment has no binding. Throws when the picture can't be read, or what came back is not tiny: that may show her. */
export async function tinyPicture(env: TinyPictureEnv, bytes: ArrayBuffer): Promise<ArrayBuffer | null> {
	const images = env.IMAGES as ImagesLike | undefined;
	if (!images) return null;
	const out = await images.input(streamOf(bytes)).transform({ width: TINY_SIDE, height: TINY_SIDE, fit: 'scale-down' }).output({ format: 'image/jpeg', quality: 90, anim: false });
	const tiny = await new Response(out.image()).arrayBuffer();
	const { width, height } = await images.info(streamOf(tiny));
	if (!width || !height || Math.max(width, height) > TINY_SIDE) throw new Error(`The small picture is ${width} x ${height}`);
	return tiny;
}
