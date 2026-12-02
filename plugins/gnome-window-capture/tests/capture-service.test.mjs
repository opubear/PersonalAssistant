import assert from 'node:assert/strict';
import test from 'node:test';
import { CaptureError, WindowCaptureService } from '../extension/capture-service.js';

function fixture() {
  let finish;
  let fail;
  const result = new Promise((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const host = {
    reason: '',
    captures: 0,
    unavailableReason() {
      return this.reason;
    },
    captureWindow() {
      this.captures++;
      return result;
    },
  };
  return { service: new WindowCaptureService('secret', host), host, finish, fail };
}

const errorCode = (code) => (error) => error instanceof CaptureError && error.code === code;

test('invalid credentials and locked sessions never capture a window', async () => {
  const { service, host } = fixture();
  await assert.rejects(service.capture('wrong'), errorCode('AccessDenied'));
  host.reason = '锁屏';
  await assert.rejects(service.capture('secret'), /锁屏/);
  assert.equal(host.captures, 0);
});

test('a request snapshots immediately and concurrent requests are rejected', async () => {
  const { service, host, finish } = fixture();
  const first = service.capture('secret');
  assert.equal(host.captures, 1);
  await assert.rejects(service.capture('secret'), errorCode('Busy'));
  finish({ png: 'image', appName: 'Editor' });
  assert.deepEqual(await first, { png: 'image', appName: 'Editor' });
  assert.equal(service.busy, false);
});

test('locking during encoding discards the image and releases the busy state', async () => {
  const { service, host, finish } = fixture();
  const capture = service.capture('secret');
  host.reason = '锁屏';
  finish({ png: 'private image' });
  await assert.rejects(capture, /锁屏/);
  assert.equal(service.busy, false);
});

test('disabling a plugin invalidates pending replies and future requests', async () => {
  const { service, host, finish } = fixture();
  const capture = service.capture('secret');
  service.close();
  finish({ png: 'private image' });
  await assert.rejects(capture, errorCode('Unavailable'));
  await assert.rejects(service.capture('secret'), errorCode('Unavailable'));
  assert.equal(host.captures, 1);
  assert.equal(service.token, null);
});

test('a failed screenshot does not block subsequent requests', async () => {
  const { service, host, fail } = fixture();
  const capture = service.capture('secret');
  fail(new Error('window disappeared'));
  await assert.rejects(capture, /window disappeared/);
  host.captureWindow = () => ({ png: 'next image' });
  assert.deepEqual(await service.capture('secret'), { png: 'next image' });
});
