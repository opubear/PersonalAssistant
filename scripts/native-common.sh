#!/bin/bash
# Shared by native build/test entry points; all paths belong to this repository.
qiyi_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
qiyi_capture_package="$qiyi_root/apps/capture"
qiyi_native_build="$qiyi_root/.local/native"
qiyi_qt_build="$qiyi_root/.local/qt"
qiyi_swift=(swift)
if [[ "$(uname -s)" == Darwin ]]; then qiyi_swift=(xcrun swift); fi
if [[ -n "${QIYI_SWIFT_EXECUTABLE:-}" ]]; then qiyi_swift=("$QIYI_SWIFT_EXECUTABLE"); fi
export CLANG_MODULE_CACHE_PATH="$qiyi_native_build/ModuleCache"
qiyi_swift_options=(--package-path "$qiyi_capture_package" --disable-sandbox --scratch-path "$qiyi_native_build"
    --cache-path "$qiyi_native_build/cache" --config-path "$qiyi_native_build/config"
    --security-path "$qiyi_native_build/security"
    -Xswiftc -module-cache-path -Xswiftc "$CLANG_MODULE_CACHE_PATH")
qiyi_qt_options=()
for qiyi_qmake in qmake6 qmake; do
    if command -v "$qiyi_qmake" >/dev/null 2>&1 && [[ "$("$qiyi_qmake" -query QT_VERSION)" == 6.* ]]; then
        qiyi_qt_options=(-DCMAKE_PREFIX_PATH="$("$qiyi_qmake" -query QT_INSTALL_PREFIX)")
        break
    fi
done

qiyi_require_native_tools() {
    local qiyi_swift_version
    if [[ "$(uname -s)" == Darwin ]] && {
       ! qiyi_swift_version="$("${qiyi_swift[@]}" --version 2>/dev/null)" ||
       [[ ! "$qiyi_swift_version" =~ Swift\ version\ ([0-9]+) ]] || (( BASH_REMATCH[1] < 6 )); }; then
        echo "需要 Swift 6 或更新版本。请安装工具链并加入 PATH，或设置 QIYI_SWIFT_EXECUTABLE。https://www.swift.org/install/" >&2
        return 1
    fi
    if ! command -v cmake >/dev/null 2>&1; then echo "需要 CMake 3.21 或更新版本。" >&2; return 1; fi
}
