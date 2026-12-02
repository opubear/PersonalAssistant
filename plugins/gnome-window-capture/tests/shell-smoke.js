import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

export const METRICS = {};
const uuid = 'qiyi-window-capture@local.qiyi';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function call(method, parameters = null) {
  return new Promise((resolve, reject) => {
    Gio.DBus.session.call(
      'local.qiyi.WindowCapture',
      '/local/qiyi/WindowCapture',
      'local.qiyi.WindowCapture1',
      method,
      parameters,
      null,
      Gio.DBusCallFlags.NO_AUTO_START,
      5000,
      null,
      (connection, result) => {
        try {
          resolve(connection.call_finish(result).deepUnpack());
        } catch (error) {
          reject(error);
        }
      },
    );
  });
}

function runHelper(helper, args) {
  const child = Gio.Subprocess.new(
    [helper, ...args],
    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
  );
  return new Promise((resolve, reject) => {
    child.communicate_utf8_async(null, null, (process, result) => {
      try {
        const [, stdout, stderr] = process.communicate_utf8_finish(result);
        check(process.get_successful(), `Helper failed: ${stderr}\n${stdout}`);
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(error);
      }
    });
  });
}

export async function run() {
  Main.overview.hide();
  await Scripting.waitLeisure();
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      await call('GetVersion');
      break;
    } catch (error) {
      if (attempt === 49) throw error;
      await Scripting.sleep(100);
    }
  }
  check((await call('GetVersion'))[0] === 1, 'Unexpected protocol version');
  const tokenFile = Gio.File.new_for_path(
    GLib.build_filenamev([GLib.get_user_runtime_dir(), 'qiyi-window-capture.token']),
  );
  const [, contents] = tokenFile.load_contents(null);
  const token = new TextDecoder().decode(contents);
  check(/^[0-9a-f]{64}$/.test(token), 'Missing runtime credentials');
  const permissions = tokenFile.query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null);
  check(
    (permissions.get_attribute_uint32('unix::mode') & 0o777) === 0o600,
    'Credentials are not private',
  );
  let denied = false;
  try {
    await call('CaptureActiveWindow', new GLib.Variant('(s)', ['invalid']));
  } catch (error) {
    denied = error.message.includes('AccessDenied');
  }
  check(denied, 'Unauthenticated screenshot was not rejected');

  await Scripting.createTestWindow({ width: 320, height: 240 });
  await Scripting.waitTestWindows();
  let window;
  for (let attempt = 0; attempt < 50 && !window; attempt++) {
    window = global.get_window_actors().find((actor) => {
      const candidate = actor.meta_window;
      const app = candidate.get_wm_class() || candidate.get_gtk_application_id() || '';
      return app
        .toLowerCase()
        .replace(/[^a-z]/g, '')
        .includes('perfhelper');
    })?.meta_window;
    if (!window) await Scripting.sleep(100);
  }
  check(window, 'The isolated test window was not created');
  Main.welcomeDialog?.close();
  Main.overview.hide();
  await Scripting.waitLeisure();
  for (let attempt = 0; attempt < 50 && global.display.get_focus_window() !== window; attempt++) {
    window.activate(global.get_current_time());
    await Scripting.sleep(100);
  }
  check(
    global.display.get_focus_window() === window,
    `Test window could not receive focus; modal count: ${Main.modalCount}`,
  );
  const [encoded, appName] = await call('CaptureActiveWindow', new GLib.Variant('(s)', [token]));
  const png = GLib.base64_decode(encoded);
  check(
    png.length > 24 && png[0] === 0x89 && png[1] === 0x50,
    'The extension did not return a PNG',
  );
  const width = new DataView(png.buffer, png.byteOffset, png.byteLength).getUint32(16);
  const height = new DataView(png.buffer, png.byteOffset, png.byteLength).getUint32(20);
  check(
    width >= 320 && width < 600 && height >= 240 && height < 600,
    `Captured the wrong target: ${width}x${height}`,
  );
  check(appName.length > 0, 'Missing application name');

  const helper = GLib.getenv('QIYI_TEST_PLATFORM_HELPER');
  if (helper) {
    const status = await runHelper(helper, ['status']);
    check(
      status.captureBackend === 'gnome' && status.captureMode === 'focusedWindow',
      'App did not discover the plugin',
    );
    const capture = await runHelper(helper, ['capture', '--desktop']);
    check(
      capture.appName === appName && capture.png.length > 0,
      'App bridge did not receive the captured window',
    );
  }
  Main.extensionManager.disableExtension(uuid);
  await Scripting.sleep(200);
  check(!tokenFile.query_exists(null), 'Disabling the extension did not remove credentials');
  await Scripting.destroyTestWindows();
  console.log(`QIYI_GNOME_SMOKE_PASS ${width}x${height}`);
}
