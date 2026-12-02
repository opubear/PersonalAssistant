#!/bin/bash
set -euo pipefail
source "$(dirname -- "$0")/scripts/native-common.sh"
qiyi_require_native_tools
cd "$qiyi_root"
mkdir -p "$qiyi_root/.local"
npm run typecheck
npm test
npm run build
cmake -S "$qiyi_root/apps/desktop/qt" -B "$qiyi_qt_build" -DCMAKE_BUILD_TYPE=Release "${qiyi_qt_options[@]}"
cmake --build "$qiyi_qt_build" --parallel
if [[ "$(uname -s)" == Linux ]]; then
    export QIYI_LINUX_PLATFORM_HELPER="$qiyi_qt_build/qiyi-linux-platform"
fi
testing_flags=()
if [[ "$(uname -s)" == Darwin ]]; then
    swift_usr="$(cd -- "$(dirname -- "$(xcrun --find swift)")/.." && pwd)"
    testing_plugin="$swift_usr/lib/swift/host/plugins/testing/libTestingMacros.dylib"
    if [[ -f "$testing_plugin" ]]; then testing_flags=(-Xswiftc -load-plugin-library -Xswiftc "$testing_plugin"); fi
fi
if [[ "$(uname -s)" == Darwin ]]; then
    "${qiyi_swift[@]}" test "${qiyi_swift_options[@]}" --disable-xctest --enable-swift-testing "${testing_flags[@]}"
    debug_bin="$("${qiyi_swift[@]}" build "${qiyi_swift_options[@]}" -c debug --show-bin-path)"
    node scripts/write-capture-launcher.mjs --output "$qiyi_qt_build/qiyi-capture-service" \
        --entry "$qiyi_root/dist/desktop/capture-service.js" --native-backend "$debug_bin/qiyi-native-service"
else
    node scripts/write-capture-launcher.mjs --output "$qiyi_qt_build/qiyi-capture-service" \
        --entry "$qiyi_root/dist/desktop/capture-service.js" --platform-helper "$qiyi_qt_build/qiyi-linux-platform"
fi
export QIYI_TEST_BACKEND="$qiyi_qt_build/qiyi-capture-service"
export QIYI_FAKE_PI="$qiyi_root/apps/desktop/qt/tests/fake_pi.py"
export QIYI_DESKTOP_ENTRY="$qiyi_root/dist/desktop/main.js"
export QIYI_SERVER_ENTRY="$qiyi_root/dist/server/main.js"
export QIYI_DESKTOP_PREVIEW="$qiyi_root/.local/desktop-preview.png"
python3 -m unittest discover -s "$qiyi_root/apps/desktop/qt/tests" -p test_service.py -v
ctest --test-dir "$qiyi_qt_build" --output-on-failure
