'use strict';

const express = require('express');
const {
  requireExternalApiEnabled,
  blockNonGetMethods,
  preAuthIpLimiter,
  requireApiKey,
  requireEndpoint,
  requireAnyScope,
} = require('../middleware/apiKeyAuth');
const {
  listOrders,
  getOrderBySoid,
  getOrderByDocuNo,
} = require('../services/external-orders-service');

function buildExternalV1Router(deps = {}) {
  const router = express.Router();
  const keyMiddleware = deps.requireApiKey || requireApiKey;
  const ordersSvc = deps.ordersService || { listOrders, getOrderBySoid, getOrderByDocuNo };

  router.use(requireExternalApiEnabled);
  router.use(blockNonGetMethods);
  router.use(preAuthIpLimiter);
  router.use(keyMiddleware);

  function sendError(res, err) {
    const status = Number(err?.status) || 500;
    const code = err?.code || (status === 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR');
    if (status >= 400 && status < 500) {
      res.locals.deniedReason = code;
    }
    const message = status >= 500 ? 'Internal server error' : (err?.message || code);
    return res.status(status).json({ code, message });
  }

  router.get('/me', requireEndpoint('me.read'), (req, res) => {
    const c = req.apiClient;
    res.locals.externalRowCount = 1;
    res.json({
      clientName: c.clientName,
      keyPrefix: c.keyPrefix,
      boundDatabase: c.boundDatabase,
      allowedEndpoints: c.allowedEndpoints,
      scopes: c.scopes,
      limits: {
        rateLimitPerMin: c.rateLimitPerMin,
        dailyQuota: c.dailyQuota,
        maxConcurrency: c.maxConcurrency,
        maxPageSize: c.maxPageSize,
        maxDateRangeDays: c.maxDateRangeDays,
        minDocuDate: c.minDocuDate || null,
      },
      expiresAt: c.expiresAt || null,
      apiVersion: 'v1',
    });
  });

  router.get(
    '/orders',
    requireEndpoint('orders.list'),
    requireAnyScope('orders:103:read', 'orders:104:read'),
    async (req, res) => {
      try {
        const result = await ordersSvc.listOrders(req.query, req.apiClient);
        res.locals.externalRowCount = result.data.length;
        res.json({
          ...result,
          meta: { database: req.apiClient.boundDatabase, apiVersion: 'v1' },
        });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/bookings',
    requireEndpoint('bookings.list'),
    requireAnyScope('orders:103:read'),
    async (req, res) => {
      try {
        const result = await ordersSvc.listOrders({ ...req.query, docuType: '103' }, req.apiClient);
        res.locals.externalRowCount = result.data.length;
        res.json({
          ...result,
          meta: { database: req.apiClient.boundDatabase, apiVersion: 'v1', docuType: 103 },
        });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/sales-orders',
    requireEndpoint('sales_orders.list'),
    requireAnyScope('orders:104:read'),
    async (req, res) => {
      try {
        const result = await ordersSvc.listOrders({ ...req.query, docuType: '104' }, req.apiClient);
        res.locals.externalRowCount = result.data.length;
        res.json({
          ...result,
          meta: { database: req.apiClient.boundDatabase, apiVersion: 'v1', docuType: 104 },
        });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  // Must come before /orders/:soid so 'by-docuno' is never treated as an :soid
  router.get(
    '/orders/by-docuno/:docuNo',
    requireEndpoint('orders.by_docuno'),
    requireAnyScope('orders:103:read', 'orders:104:read'),
    async (req, res) => {
      try {
        const data = await ordersSvc.getOrderByDocuNo(req.params.docuNo, req.query, req.apiClient);
        res.locals.externalRowCount = 1;
        res.json({
          data,
          meta: { database: req.apiClient.boundDatabase, apiVersion: 'v1' },
        });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  router.get(
    '/orders/:soid',
    requireEndpoint('orders.detail'),
    requireAnyScope('orders:103:read', 'orders:104:read'),
    async (req, res) => {
      try {
        const data = await ordersSvc.getOrderBySoid(req.params.soid, req.apiClient);
        res.locals.externalRowCount = 1;
        res.json({
          data,
          meta: { database: req.apiClient.boundDatabase, apiVersion: 'v1' },
        });
      } catch (err) {
        sendError(res, err);
      }
    }
  );

  return router;
}

module.exports = buildExternalV1Router();
module.exports.buildExternalV1Router = buildExternalV1Router;
