const express = require('express');
const mongoose = require('mongoose');
const { sendSuccess } = require('../utils/responseHandler');

const router = express.Router();


router.get('/', (req, res) => {
  const dbStates = ['disconnected', 'connected', 'connecting', 'disconnecting'];
  const readyState = mongoose.connection?.readyState ?? 0;
  const isDbConnected = readyState === 1;

  const healthData = {
    status: isDbConnected ? 'OK' : 'DEGRADED',
    timestamp: new Date().toISOString(),
    uptime: `${Math.floor(process.uptime())}s`,
    environment: process.env.NODE_ENV || 'development',
    database: {
      state: dbStates[readyState] || 'unknown',
      host: mongoose.connection?.host || 'N/A',
      name: mongoose.connection?.name || 'N/A',
    },
    memory: {
      rss: `${Math.round(process.memoryUsage().rss / 1024 / 1024)}MB`,
      heapUsed: `${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)}MB`,
      heapTotal: `${Math.round(process.memoryUsage().heapTotal / 1024 / 1024)}MB`,
    },
  };

  if (!isDbConnected) {
    return res.status(503).json({
      success: false,
      message: 'Server unavailable: database disconnected',
      data: healthData,
    });
  }

  return sendSuccess(res, 200, 'Server is healthy', healthData);
});

module.exports = router;
