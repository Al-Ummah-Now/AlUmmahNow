/** Where a stream's record is kept (the videos bucket), and what it says, without the services of ./streams. */
export const streamKey = (id: string) => `livestream:${id}`;

/** Hidden or deleted by a moderator (or a suspension): nothing is provisioned for it, and it does not go on air. */
export const streamIsRemoved = (stream: object): boolean => {
	const { isHidden, isDeleted } = stream as { isHidden?: boolean; isDeleted?: boolean };
	return isHidden === true || isDeleted === true;
};
