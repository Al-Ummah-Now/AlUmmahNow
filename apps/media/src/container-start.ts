/**
 * Cloudflare Containers startup options and transient capacity retry (apps/media).
 *
 * `@cloudflare/containers` defaults `startAndWaitForPorts()` to an 8 s `instanceGetTimeoutMS` with
 * 300 ms polling (27 rapid `container.start()` attempts) and no outer backoff. During cold VM
 * provisioning, rollout churn, or regional capacity bursts, Cloudflare can briefly answer
 * "There is no container instance that can be provided to this Durable Object, try again later".
 *
 * Raising the instance timeout, slowing the inner poll interval to 1 s, and retrying capacity/rate
 * errors with bounded jittered backoff absorbs short allocation blips without hammering the
 * container scheduler or failing fast on non-capacity crashes.
 */

export interface ContainerStartCancellationOptions {
	instanceGetTimeoutMS?: number;
	portReadyTimeoutMS?: number;
	waitInterval?: number;
}

/**
 * Inner `startAndWaitForPorts` cancellation options:
 * - `waitInterval: 1000` avoids hammering `container.start()` every 300 ms (and stays clear of
 *   per-second start rate limits).
 * - `portReadyTimeoutMS` must exceed `instanceGetTimeoutMS` because `@cloudflare/containers`
 *   subtracts instance-acquisition tries from the port-readiness budget (`triesLeft = totalPortReadyTries - triesUsed`),
 *   leaving at least 20 s for port 8080 once an instance is assigned.
 */
export const CONTAINER_START_OPTIONS: Readonly<Required<ContainerStartCancellationOptions>> = {
	instanceGetTimeoutMS: 15_000,
	portReadyTimeoutMS: 35_000,
	waitInterval: 1_000,
};

export const CONTAINER_CAPACITY_RETRY_DELAYS_MS: readonly number[] = [1_500, 3_500];
export const CONTAINER_CAPACITY_RETRY_JITTER_MS = 500;

const CAPACITY_PATTERN = /no container instance|max_instances|capacity|not available at this time|too many containers per second|too many/i;

const NO_INSTANCE_PATTERN = /no container instance|max_instances|container[^.]{0,80}not available at this time|too many containers/i;

/**
 * The same for the text of a whole job's failure, which may come from FFmpeg ("Too many packets
 * buffered") as well as from a start: only the platform's own words count.
 */
export const foundNoContainer = (error: string | undefined): boolean => NO_INSTANCE_PATTERN.test(error ?? '');

/** True when a container start error reflects temporary instance/capacity unavailability or start rate limiting. */
export function isContainerCapacityError(error: unknown, depth = 0): boolean {
	if (!error || depth > 3) return false;
	const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
	if (CAPACITY_PATTERN.test(message)) return true;
	if (typeof error === 'object' && 'cause' in error && (error as { cause?: unknown }).cause) {
		return isContainerCapacityError((error as { cause?: unknown }).cause, depth + 1);
	}
	return false;
}

export interface StartContainerRetryOptions {
	maxAttempts?: number;
	delaysMs?: readonly number[];
	jitterMs?: number;
	cancellationOptions?: ContainerStartCancellationOptions;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	onRetry?: (info: { attempt: number; maxAttempts: number; delayMs: number; error: unknown }) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Run `startFn` with capacity-aware options and bounded jittered backoff on transient capacity errors only. */
export async function startContainerWithRetry(
	startFn: (cancellationOptions: ContainerStartCancellationOptions) => Promise<void>,
	opts: StartContainerRetryOptions = {},
): Promise<void> {
	const maxAttempts = Math.max(1, opts.maxAttempts ?? CONTAINER_CAPACITY_RETRY_DELAYS_MS.length + 1);
	const delaysMs = opts.delaysMs ?? CONTAINER_CAPACITY_RETRY_DELAYS_MS;
	const jitterMs = opts.jitterMs ?? CONTAINER_CAPACITY_RETRY_JITTER_MS;
	const cancellationOptions: ContainerStartCancellationOptions = {
		...CONTAINER_START_OPTIONS,
		...opts.cancellationOptions,
	};
	const sleep = opts.sleep ?? defaultSleep;
	const random = opts.random ?? Math.random;

	for (let attempt = 1; ; attempt++) {
		try {
			await startFn(cancellationOptions);
			return;
		} catch (error) {
			if (attempt >= maxAttempts || !isContainerCapacityError(error)) {
				throw error;
			}
			const base = delaysMs[Math.min(attempt - 1, delaysMs.length - 1)] ?? 1_500;
			const delayMs = base + Math.round(Math.max(0, Math.min(1, random())) * jitterMs);
			opts.onRetry?.({ attempt, maxAttempts, delayMs, error });
			await sleep(delayMs);
		}
	}
}
