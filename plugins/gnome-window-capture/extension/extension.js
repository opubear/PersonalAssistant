// SPDX-License-Identifier: GPL-3.0-or-later
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { CaptureError, protocolVersion, WindowCaptureService } from './capture-service.js';

const busName = 'local.qiyi.WindowCapture';
const objectPath = '/local/qiyi/WindowCapture';
const interfaceXml = `<node><interface name="local.qiyi.WindowCapture1">
  <method name="GetVersion"><arg type="u" direction="out" name="version"/></method>
  <method name="CaptureActiveWindow">
    <arg type="s" direction="in" name="token"/>
    <arg type="s" direction="out" name="png"/>
    <arg type="s" direction="out" name="appName"/>
  </method>
</interface></node>`;
const maximumImageBytes = 20 * 1024 * 1024;

function createToken() {
  const random = Gio.File.new_for_path('/dev/urandom').read(null);
  try {
    const bytes = random.read_bytes(32, null).get_data();
    if (bytes.length !== 32) throw new Error('无法生成截图插件的会话凭据。');
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  } finally {
    random.close(null);
  }
}

export default class QiyiWindowCapture extends Extension {
  enable() {
    this._enabled = true;
    this._lockdown = new Gio.Settings({ schema_id: 'org.gnome.desktop.lockdown' });
    this._owner = Gio.bus_own_name_on_connection(
      Gio.DBus.session,
      busName,
      Gio.BusNameOwnerFlags.NONE,
      () => this._publish(),
      () => this._unpublish(),
    );
  }

  _publish() {
    if (!this._enabled) return;
    try {
      this._token = createToken();
      this._tokenFile = Gio.File.new_for_path(
        GLib.build_filenamev([GLib.get_user_runtime_dir(), 'qiyi-window-capture.token']),
      );
      // Replace the directory entry rather than following an existing symlink.
      this._tokenFile.replace_contents(
        this._token,
        null,
        false,
        Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION,
        null,
      );
      this._service = new WindowCaptureService(this._token, {
        unavailableReason: () => this._unavailableReason(),
        captureWindow: () => this._captureWindow(),
      });
      this._exported = Gio.DBusExportedObject.wrapJSObject(interfaceXml, this);
      this._exported.export(Gio.DBus.session, objectPath);
    } catch (error) {
      this._unpublish();
      console.error(`Qiyi Window Capture: ${error.message}`);
    }
  }

  GetVersion() {
    return protocolVersion;
  }

  CaptureActiveWindowAsync([token], invocation) {
    this._service
      .capture(token)
      .then(({ png, appName }) => {
        invocation.return_value(new GLib.Variant('(ss)', [png, appName]));
      })
      .catch((error) => {
        const code = error instanceof CaptureError ? error.code : 'Failed';
        invocation.return_dbus_error(`${busName}.Error.${code}`, error.message);
      });
  }

  _unavailableReason() {
    if (
      !this._enabled ||
      !Main.sessionMode.hasWindows ||
      Main.sessionMode.isLocked ||
      Main.sessionMode.isGreeter ||
      Main.screenShield?.locked
    )
      return '锁屏或登录界面不允许截图。';
    if (this._lockdown.get_boolean('disable-save-to-disk')) return '系统策略禁止保存截图。';
    if (Main.overview.visible) return '请先退出应用概览并聚焦目标窗口。';
    return '';
  }

  async _captureWindow() {
    const window = global.display.get_focus_window();
    const actor = window?.get_compositor_private();
    if (
      !window ||
      !actor ||
      window.minimized ||
      [Meta.WindowType.DESKTOP, Meta.WindowType.DOCK].includes(window.get_window_type())
    )
      throw new CaptureError('NoWindow', '当前没有可截图的活动窗口。');
    const rect = window.get_frame_rect();
    const scale = actor.get_resource_scale();
    if (rect.width <= 0 || rect.height <= 0 || rect.width * rect.height * scale * scale > 64000000)
      throw new CaptureError('Failed', '目标窗口尺寸无效或过大。');
    const appName =
      Shell.WindowTracker.get_default().get_window_app(window)?.get_name() ||
      window.get_wm_class() ||
      'Window';
    const stream = Gio.MemoryOutputStream.new_resizable();
    const screenshot = new Shell.Screenshot();
    try {
      // GNOME 50 snapshots the focused window synchronously here, then encodes
      // that snapshot asynchronously. Later focus changes cannot redirect it.
      await new Promise((resolve, reject) => {
        screenshot.screenshot_window(true, false, stream, (source, result) => {
          try {
            source.screenshot_window_finish(result);
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      });
      stream.close(null);
      if (stream.get_data_size() <= 8 || stream.get_data_size() > maximumImageBytes)
        throw new CaptureError('Failed', '窗口截图为空或超过 20 MB。');
      const bytes = stream.steal_as_bytes().get_data();
      return { png: GLib.base64_encode(bytes), appName };
    } finally {
      if (!stream.is_closed()) stream.close(null);
    }
  }

  _unpublish() {
    this._service?.close();
    this._service = null;
    this._exported?.unexport();
    this._exported = null;
    if (this._tokenFile && this._token) {
      try {
        const [, contents] = this._tokenFile.load_contents(null);
        if (new TextDecoder().decode(contents) === this._token) this._tokenFile.delete(null);
      } catch {
        /* The runtime directory may already have been removed. */
      }
    }
    this._tokenFile = null;
    this._token = null;
  }

  disable() {
    this._enabled = false;
    this._unpublish();
    if (this._owner) Gio.bus_unown_name(this._owner);
    this._owner = 0;
    this._lockdown = null;
  }
}
