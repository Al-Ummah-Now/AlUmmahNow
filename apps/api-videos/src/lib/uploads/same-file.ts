/**
 * Which file an upload was created for. A video keeps only its last upload, also when that one was of
 * another file (a re-upload takes any file), so a client may go on in it only with the same file:
 * otherwise one video is made of two. The answers that name an earlier upload (tusUploadId) name its
 * file too, and an initiate leaves out an upload that is known to be of another one.
 */

import type { UploadFingerprint } from './initiateOnce';
import type { VideoTusUpload } from './lifecycle';

const MAX_NAME = 512;

/** `Upload-Metadata` values are decoded byte by byte (parseTusMetadata): a name is UTF-8. */
const utf8 = (binary: string): string => new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));

/** The file named in a new upload's metadata: `filename`, and `filehash` (SHA-256 of the first and last MiB, hex). */
export function uploadedFile(metadata: Record<string, string>): Pick<VideoTusUpload, 'fileName' | 'fileHash'> {
	const fileName = utf8(metadata.filename ?? '');
	const fileHash = metadata.filehash ?? '';
	return {
		...(fileName && fileName.length <= MAX_NAME ? { fileName } : {}),
		...(/^[a-f0-9]{64}$/.test(fileHash) ? { fileHash } : {}),
	};
}

/** Its file for an answer that names the upload. */
export function earlierFile(upload: VideoTusUpload | undefined): { tusUploadFileName?: string; tusUploadFileHash?: string } {
	return {
		...(upload?.fileName ? { tusUploadFileName: upload.fileName } : {}),
		...(upload?.fileHash ? { tusUploadFileHash: upload.fileHash } : {}),
	};
}

/** Known to be of another file than the one the fingerprint is of: by the content, else by the name. */
export function isOtherFile(upload: VideoTusUpload, file: UploadFingerprint): boolean {
	if (upload.fileHash) return upload.fileHash !== file.hash;
	return !!upload.fileName && upload.fileName.normalize('NFC') !== file.name.normalize('NFC');
}
