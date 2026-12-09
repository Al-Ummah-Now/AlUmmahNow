/**
 * Tests for VideoErrorHandler
 */

import {
  VideoErrorHandler,
  createVideoErrorHandler,
  VideoErrorType,
  VideoErrorSeverity,
  VideoError,
} from '@/lib/video/error-handler';

describe('VideoErrorHandler', () => {
  let errorHandler: VideoErrorHandler;

  beforeEach(() => {
    errorHandler = createVideoErrorHandler();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('categorizeError', () => {
    it('should categorize Video.js network errors', () => {
      const videoJsError = { code: 2, message: 'Network error' };
      const result = errorHandler.categorizeError(videoJsError);

      expect(result.type).toBe(VideoErrorType.NETWORK_ERROR);
      expect(result.severity).toBe(VideoErrorSeverity.WARNING);
      expect(result.retryable).toBe(true);
    });

    it('should categorize Video.js decode errors', () => {
      const videoJsError = { code: 3, message: 'Decode error' };
      const result = errorHandler.categorizeError(videoJsError);

      expect(result.type).toBe(VideoErrorType.DECODE_ERROR);
      expect(result.severity).toBe(VideoErrorSeverity.CRITICAL);
      expect(result.retryable).toBe(false);
    });

    it('should categorize Video.js format errors', () => {
      const videoJsError = { code: 4, message: 'Format not supported' };
      const result = errorHandler.categorizeError(videoJsError);

      expect(result.type).toBe(VideoErrorType.FORMAT_ERROR);
      expect(result.severity).toBe(VideoErrorSeverity.CRITICAL);
      expect(result.fallbackAvailable).toBe(true);
    });

    it('should categorize HLS errors', () => {
      const hlsError = {
        type: 'networkError',
        details: 'manifestLoadError',
        fatal: true,
      };
      const result = errorHandler.categorizeError(hlsError);

      expect(result.type).toBe(VideoErrorType.HLS_ERROR);
      expect(result.severity).toBe(VideoErrorSeverity.CRITICAL);
      expect(result.fallbackAvailable).toBe(true);
    });

    it('should categorize network errors', () => {
      const networkError = new Error('Network request failed');
      networkError.name = 'NetworkError';
      const result = errorHandler.categorizeError(networkError);

      expect(result.type).toBe(VideoErrorType.NETWORK_ERROR);
      expect(result.retryable).toBe(true);
    });

    it('should categorize timeout errors', () => {
      const timeoutError = new Error('Request timed out');
      timeoutError.name = 'TimeoutError';
      const result = errorHandler.categorizeError(timeoutError);

      expect(result.type).toBe(VideoErrorType.TIMEOUT_ERROR);
      expect(result.retryable).toBe(true);
    });

    it('should categorize unknown errors', () => {
      const unknownError = new Error('Something went wrong');
      const result = errorHandler.categorizeError(unknownError);

      expect(result.type).toBe(VideoErrorType.UNKNOWN_ERROR);
      expect(result.severity).toBe(VideoErrorSeverity.CRITICAL);
    });

    it('should include timestamp in categorized errors', () => {
      const error = new Error('Test error');
      const result = errorHandler.categorizeError(error);

      expect(result.timestamp).toBeDefined();
      expect(typeof result.timestamp).toBe('number');
    });
  });

  describe('source errors caused by the network (#298)', () => {
    const unsupported = { code: 4, message: 'No compatible source was found for this media.' };

    it('reports code 4 right after a network error as a retryable network error', () => {
      errorHandler.categorizeError({ code: 2, message: 'HLS playlist request error at URL: https://cdn/x.m3u8' });
      const result = errorHandler.categorizeError(unsupported);
      expect(result.type).toBe(VideoErrorType.NETWORK_ERROR);
      expect(result.retryable).toBe(true);
      expect(result.fallbackAvailable).toBe(false);
    });

    it('reports code 4 naming a failed request as a network error', () => {
      const result = errorHandler.categorizeError({ code: 4, message: 'HLS playlist request error at URL: https://cdn/x.m3u8' });
      expect(result.type).toBe(VideoErrorType.NETWORK_ERROR);
    });

    it('keeps a real format error, including long after an old network error', () => {
      expect(errorHandler.categorizeError(unsupported).type).toBe(VideoErrorType.FORMAT_ERROR);
      const now = jest.spyOn(Date, 'now');
      now.mockReturnValue(1000);
      errorHandler.categorizeError({ code: 2, message: 'offline' });
      now.mockReturnValue(1000 + 31000);
      expect(errorHandler.categorizeError(unsupported).type).toBe(VideoErrorType.FORMAT_ERROR);
      now.mockRestore();
    });
  });

  describe('handleWithRetry', () => {
    it('should retry on retryable errors', async () => {
      const retryCallback = jest.fn().mockResolvedValue(undefined);
      const error: VideoError = {
        type: VideoErrorType.NETWORK_ERROR,
        severity: VideoErrorSeverity.WARNING,
        message: 'Network error',
        timestamp: Date.now(),
        retryable: true,
        fallbackAvailable: false,
      };

      await errorHandler.handleWithRetry(error, retryCallback);

      expect(retryCallback).toHaveBeenCalledTimes(1);
    });

    it('should not retry on non-retryable errors', async () => {
      const retryCallback = jest.fn();
      const error: VideoError = {
        type: VideoErrorType.DECODE_ERROR,
        severity: VideoErrorSeverity.CRITICAL,
        message: 'Decode error',
        timestamp: Date.now(),
        retryable: false,
        fallbackAvailable: false,
      };

      await expect(errorHandler.handleWithRetry(error, retryCallback)).rejects.toEqual(error);
      expect(retryCallback).not.toHaveBeenCalled();
    });

    it('should respect max retry limit', async () => {
      jest.useFakeTimers();
      const networkError = new Error('Network request failed');
      networkError.name = 'NetworkError';
      const retryCallback = jest.fn().mockRejectedValue(networkError);
      const error: VideoError = {
        type: VideoErrorType.NETWORK_ERROR,
        severity: VideoErrorSeverity.WARNING,
        message: 'Network error',
        timestamp: Date.now(),
        retryable: true,
        fallbackAvailable: false,
      };

      const retryPromise = errorHandler.handleWithRetry(error, retryCallback);
      const rejection = expect(retryPromise).rejects.toBeDefined();

      // Run all timers to completion
      await jest.runAllTimersAsync();

      jest.useRealTimers();
      await rejection;
      expect(retryCallback).toHaveBeenCalledTimes(3);
    });

    it('should use exponential backoff', async () => {
      jest.useFakeTimers();
      const networkError = new Error('Network request failed');
      networkError.name = 'NetworkError';
      const retryCallback = jest.fn()
        .mockRejectedValueOnce(networkError)
        .mockResolvedValue(undefined);

      const error: VideoError = {
        type: VideoErrorType.NETWORK_ERROR,
        severity: VideoErrorSeverity.WARNING,
        message: 'Network error',
        timestamp: Date.now(),
        retryable: true,
        fallbackAvailable: false,
      };

      const retryPromise = errorHandler.handleWithRetry(error, retryCallback);

      jest.advanceTimersByTime(1000);
      await Promise.resolve();

      jest.useRealTimers();
      await retryPromise;

      expect(retryCallback).toHaveBeenCalledTimes(2);
    });
  });

  describe('error reporters', () => {
    it('should call error reporters', async () => {
      const reporter = jest.fn();
      errorHandler.addErrorReporter(reporter);

      const error: VideoError = {
        type: VideoErrorType.NETWORK_ERROR,
        severity: VideoErrorSeverity.WARNING,
        message: 'Network error',
        timestamp: Date.now(),
        retryable: false,
        fallbackAvailable: false,
      };

      const retryCallback = jest.fn();
      await expect(errorHandler.handleWithRetry(error, retryCallback)).rejects.toEqual(error);

      expect(reporter).toHaveBeenCalledWith(error);
    });

    it('should remove error reporters', async () => {
      const reporter = jest.fn();
      errorHandler.addErrorReporter(reporter);
      errorHandler.removeErrorReporter(reporter);

      const error: VideoError = {
        type: VideoErrorType.NETWORK_ERROR,
        severity: VideoErrorSeverity.WARNING,
        message: 'Network error',
        timestamp: Date.now(),
        retryable: false,
        fallbackAvailable: false,
      };

      const retryCallback = jest.fn();
      await expect(errorHandler.handleWithRetry(error, retryCallback)).rejects.toEqual(error);

      expect(reporter).not.toHaveBeenCalled();
    });
  });

  describe('retry count management', () => {
    it('should track retry count', async () => {
      const retryCallback = jest.fn().mockRejectedValue(new Error('Fail'));
      const error: VideoError = {
        type: VideoErrorType.NETWORK_ERROR,
        severity: VideoErrorSeverity.WARNING,
        message: 'Network error',
        timestamp: Date.now(),
        retryable: true,
        fallbackAvailable: false,
      };

      await expect(errorHandler.handleWithRetry(error, retryCallback)).rejects.toBeDefined();

      expect(errorHandler.getRetryCount()).toBe(0); // Reset after max retries
    });

    it('should reset retry count', () => {
      errorHandler.resetRetryCount();
      expect(errorHandler.getRetryCount()).toBe(0);
    });

    it('should check for remaining retries', () => {
      expect(errorHandler.hasRetriesRemaining()).toBe(true);
    });
  });

  describe('getLastError', () => {
    it('should return the last error', async () => {
      const error: VideoError = {
        type: VideoErrorType.NETWORK_ERROR,
        severity: VideoErrorSeverity.WARNING,
        message: 'Network error',
        timestamp: Date.now(),
        retryable: false,
        fallbackAvailable: false,
      };

      const retryCallback = jest.fn();
      await expect(errorHandler.handleWithRetry(error, retryCallback)).rejects.toEqual(error);

      const lastError = errorHandler.getLastError();
      expect(lastError).toEqual(error);
    });
  });
});
