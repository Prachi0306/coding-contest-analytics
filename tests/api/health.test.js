const mongoose = require('mongoose');
const request = require('supertest');
const createApp = require('../../src/app');

describe('API Health Check', () => {
  let app;
  const origReadyState = mongoose.connection._readyState;

  beforeAll(() => {
    app = createApp();
  });

  afterEach(() => {
    mongoose.connection._readyState = origReadyState;
    jest.restoreAllMocks();
  });

  it('returns 200 OK and structured status when MongoDB is connected', async () => {
    mongoose.connection._readyState = 1;
    const res = await request(app).get('/api/health');

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('success', true);
    expect(res.body.data).toHaveProperty('status', 'OK');
    expect(res.body.data.database).toHaveProperty('state', 'connected');
    expect(res.body.data).toHaveProperty('timestamp');
    expect(res.body.data).toHaveProperty('environment');
  });

  it('returns 503 Service Unavailable and DEGRADED status when MongoDB is disconnected', async () => {
    mongoose.connection._readyState = 0;
    const res = await request(app).get('/api/health');

    expect(res.status).toBe(503);
    expect(res.body).toHaveProperty('success', false);
    expect(res.body.data).toHaveProperty('status', 'DEGRADED');
    expect(res.body.data.database).toHaveProperty('state', 'disconnected');
  });

  it('returns 404 for an unknown endpoint', async () => {
    const res = await request(app).get('/api/unknown-endpoint');
    expect(res.status).toBe(404);
    expect(res.body).toHaveProperty('success', false);
  });
});
