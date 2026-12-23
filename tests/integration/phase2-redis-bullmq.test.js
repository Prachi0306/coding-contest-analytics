/**
 * Optional gated live Redis + BullMQ integration verification (CCA-205).
 * Skips automatically unless TEST_REDIS_URI is set in the environment.
 * Never connects to production Redis unless explicitly pointed at it (guarded).
 */
const { Queue, Worker } = require('bullmq');

const TEST_REDIS_URI = process.env.TEST_REDIS_URI;
const describeRedis = TEST_REDIS_URI ? describe : describe.skip;

describeRedis('CCA-205 Live Redis & BullMQ Integration Verification (TEST_REDIS_URI)', () => {
  let redisConfig;
  let queues;
  let jobSystem;

  beforeAll(() => {
    if (/upstash|redislabs|render\.com|amazonaws/i.test(TEST_REDIS_URI) && process.env.ALLOW_REMOTE_TEST_REDIS !== 'true') {
      throw new Error('Refusing to run integration tests against non-local TEST_REDIS_URI.');
    }
    process.env.REDIS_URL = TEST_REDIS_URI;
    jest.resetModules();
    redisConfig = require('../../src/config/redis');
    queues = require('../../src/jobs/queues');
    jobSystem = require('../../src/jobs/index');
  });

  afterAll(async () => {
    if (jobSystem) {
      await jobSystem.shutdownJobSystem();
    }
    if (redisConfig) {
      await redisConfig.closeRedisConnections();
    }
  });

  test('initializes job system against live Redis, processes a real BullMQ job via Worker connection, and shuts down cleanly', async () => {
    const ok = await jobSystem.initJobSystem({ disableRecovery: true });
    expect(ok).toBe(true);
    expect(jobSystem.isJobSystemActive()).toBe(true);
    expect(queues.areWorkersActive()).toBe(true);

    // Verify real Worker consumes a job using createWorkerRedisConnection (maxRetriesPerRequest: null)
    const testQueueName = `cca205-live-test-${Date.now()}`;
    const qConn = redisConfig.createRedisConnection('shared-live-test');
    const wConn = redisConfig.createWorkerRedisConnection('worker-live-test');
    expect(wConn.options.maxRetriesPerRequest).toBeNull();

    const queue = new Queue(testQueueName, { connection: qConn });
    let processedPayload = null;
    const worker = new Worker(
      testQueueName,
      async (job) => {
        processedPayload = job.data;
        return { ok: true };
      },
      { connection: wConn }
    );

    const completionPromise = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Live BullMQ worker timed out')), 10000);
      worker.on('completed', (job) => {
        clearTimeout(timeout);
        resolve(job.returnvalue);
      });
      worker.on('failed', (job, err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    await queue.add('ping', { probe: 'cca-205' });
    const result = await completionPromise;
    expect(result).toEqual({ ok: true });
    expect(processedPayload).toEqual({ probe: 'cca-205' });

    await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
    await jobSystem.shutdownJobSystem();

    expect(jobSystem.isJobSystemActive()).toBe(false);
    expect(redisConfig.getTrackedConnectionCount()).toBe(0);
  });
});
