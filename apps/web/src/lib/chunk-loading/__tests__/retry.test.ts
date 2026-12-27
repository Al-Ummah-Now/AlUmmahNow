import { installChunkRetry, RETRY_DELAYS_MS, type ChunkRuntime } from '../retry';

const lost = () => Object.assign(new Error('Loading chunk 6250 failed.'), { name: 'ChunkLoadError' });

function setup(failures: number) {
  const waits: number[] = [];
  let calls = 0;
  const e = jest.fn((..._args: unknown[]): Promise<unknown> => (++calls <= failures ? Promise.reject(lost()) : Promise.resolve('loaded')));
  const runtime: ChunkRuntime = { e };
  const schedule = (fn: () => void, ms: number) => { waits.push(ms); fn(); };
  installChunkRetry(runtime, { schedule });
  return { runtime, e, waits, schedule };
}

describe('installChunkRetry', () => {
  it('asks again when a file did not arrive, and the import succeeds', async () => {
    const { runtime, e, waits } = setup(1);
    await expect(runtime.e!(6250, 'high')).resolves.toBe('loaded');
    expect(e.mock.calls).toEqual([[6250, 'high'], [6250, 'high']]);
    expect(waits).toEqual([RETRY_DELAYS_MS[0]]);
  });

  it('gives up after the last try with the original kind of error, so the version-skew recovery sees it', async () => {
    const { runtime, e, waits } = setup(99);
    await expect(runtime.e!(6250)).rejects.toMatchObject({ name: 'ChunkLoadError' });
    expect(e).toHaveBeenCalledTimes(1 + RETRY_DELAYS_MS.length);
    expect(waits).toEqual(RETRY_DELAYS_MS);
  });

  it('asks once when the file arrives', async () => {
    const { runtime, e } = setup(0);
    await runtime.e!(1);
    expect(e).toHaveBeenCalledTimes(1);
  });

  it('is installed once per runtime, and leaves a runtime without chunk loading alone', async () => {
    const { runtime, e, schedule } = setup(99);
    installChunkRetry(runtime, { schedule });
    await expect(runtime.e!(1)).rejects.toThrow();
    expect(e).toHaveBeenCalledTimes(1 + RETRY_DELAYS_MS.length);
    const empty: ChunkRuntime = {};
    installChunkRetry(empty);
    expect(empty).toEqual({});
  });
});
