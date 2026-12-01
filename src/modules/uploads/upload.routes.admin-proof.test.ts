/**
 * The Admin (backup cashier) can open a customer's GCash receipt image, over real HTTP through the
 * real upload router and access guard (user decision 2026-12-01: "make sure na makikita din ng admin
 * ang image ng receipt ng gcash"). Before, the guard allowed only the owner and the Cashier, so the
 * Admin's GCash Payment Details showed "Unable to load proof".
 * Only authentication (a test header names the user and roles) and the storage signer are replaced.
 */
import express from 'express';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({ download: vi.fn(), exists: vi.fn(), upload: vi.fn() }));

vi.mock('../../middleware/auth.js', async () => {
  const { AppError } = await import('../../utils/appError.js');
  return {
    authenticate: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
      const roles = req.header('x-test-roles');
      if (!roles) { next(AppError.unauthorized('Access token required')); return; }
      req.userId = req.header('x-test-user') || '999999999999999999999999';
      req.user = { _id: req.userId } as never;
      req.userRoles = roles.split(',') as never;
      next();
    },
  };
});
vi.mock('./upload.service.js', () => ({
  generateDownloadUrl: storage.download,
  verifyFileExists: storage.exists,
  generateUploadUrl: storage.upload,
}));

import router from './upload.routes.js';
import { errorHandler } from '../../middleware/errorHandler.js';
import { Role } from '../../utils/constants.js';

const customerId = '111111111111111111111111';
const otherCustomerId = '222222222222222222222222';
const receiptKey = `payment-proofs/${customerId}/1764566400000-receipt.jpg`;

let server: Server;
let base = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/uploads', router);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
beforeEach(() => {
  storage.download.mockReset();
  storage.exists.mockReset();
  storage.download.mockImplementation(async (key: string) => `https://r2.example.test/signed/${key}`);
  storage.exists.mockResolvedValue(true);
});

function signedDownload(roles: string, userId?: string) {
  return fetch(`${base}/uploads/signed-download-url`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-roles': roles, ...(userId ? { 'x-test-user': userId } : {}) },
    body: JSON.stringify({ key: receiptKey }),
  });
}

describe('Customer GCash receipt image access over HTTP', () => {
  it('Admin gets a signed link to the customer GCash receipt (GCash Payment Details / Approve)', async () => {
    const response = await signedDownload(Role.ADMIN);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, data: { downloadUrl: `https://r2.example.test/signed/${receiptKey}` } });
    expect(storage.download).toHaveBeenCalledWith(receiptKey);
  });

  it('Admin can also open it through the image redirect and the file check', async () => {
    const viewed = await fetch(`${base}/uploads/view?key=${encodeURIComponent(receiptKey)}`, { headers: { 'x-test-roles': Role.ADMIN }, redirect: 'manual' });
    expect(viewed.status).toBe(302);
    expect(viewed.headers.get('location')).toBe(`https://r2.example.test/signed/${receiptKey}`);
    const verified = await fetch(`${base}/uploads/verify`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-roles': Role.ADMIN }, body: JSON.stringify({ key: receiptKey }),
    });
    expect(verified.status).toBe(200);
    expect(await verified.json()).toEqual({ success: true, data: { exists: true } });
  });

  it('the Cashier and the paying customer keep their access', async () => {
    expect((await signedDownload(Role.CASHIER)).status).toBe(200);
    expect((await signedDownload(Role.CUSTOMER, customerId)).status).toBe(200);
  });

  it.each([Role.SALES_STAFF, Role.ENGINEER, Role.APPOINTMENT_AGENT, Role.FABRICATION_STAFF])('%s is still refused', async (role) => {
    const response = await signedDownload(role);
    expect(response.status).toBe(403);
    expect(storage.download).not.toHaveBeenCalled();
  });

  it('another customer is still refused', async () => {
    const response = await signedDownload(Role.CUSTOMER, otherCustomerId);
    expect(response.status).toBe(403);
    expect(storage.download).not.toHaveBeenCalled();
  });
});
