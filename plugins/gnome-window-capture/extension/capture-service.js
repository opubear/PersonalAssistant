// SPDX-License-Identifier: GPL-3.0-or-later

export const protocolVersion = 1;

export class CaptureError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Request lifecycle, independent of GNOME's rendering and D-Bus APIs. */
export class WindowCaptureService {
  constructor(token, host) {
    this.token = token;
    this.host = host;
    this.enabled = true;
    this.busy = false;
  }

  checkAvailable() {
    if (!this.enabled) throw new CaptureError('Unavailable', '截图插件已停用。');
    const reason = this.host.unavailableReason();
    if (reason) throw new CaptureError('Unavailable', reason);
  }

  async capture(token) {
    if (!this.enabled) throw new CaptureError('Unavailable', '截图插件已停用。');
    if (!this.token || token !== this.token)
      throw new CaptureError('AccessDenied', '截图插件的会话凭据无效，请重试。');
    if (this.busy) throw new CaptureError('Busy', '正在截图，请稍后重试。');
    this.checkAvailable();
    this.busy = true;
    try {
      // The host must snapshot the focused window before its first await.
      const image = await this.host.captureWindow();
      this.checkAvailable();
      return image;
    } finally {
      this.busy = false;
    }
  }

  close() {
    this.enabled = false;
    this.token = null;
  }
}
