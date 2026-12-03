/** The slice of the R2 binding the analytics lake uses (ANALYTICS_LAKE, bucket al-ummah-now-analytics-lake[-env]). */
export interface LakeObjectBody {
	arrayBuffer(): Promise<ArrayBuffer>;
	text(): Promise<string>;
	customMetadata?: Record<string, string>;
}

export interface LakeListed {
	key: string;
	size?: number;
	uploaded?: Date | string;
}

export interface LakeBucket {
	put(
		key: string,
		value: string | ArrayBuffer | ArrayBufferView,
		options?: {
			httpMetadata?: { contentType?: string; contentEncoding?: string };
			customMetadata?: Record<string, string>;
			onlyIf?: { etagDoesNotMatch?: string; etagMatches?: string };
		},
	): Promise<unknown>;
	get(key: string): Promise<LakeObjectBody | null>;
	list(options?: { prefix?: string; cursor?: string; limit?: number; delimiter?: string }): Promise<{
		objects: LakeListed[];
		truncated: boolean;
		cursor?: string;
		delimitedPrefixes?: string[];
	}>;
	delete(key: string | string[]): Promise<void>;
}
