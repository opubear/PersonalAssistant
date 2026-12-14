cmake_minimum_required(VERSION 3.21)
project(Qiyi VERSION 0.3.0 LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_AUTOMOC ON)
find_package(Qt6 6.4 REQUIRED COMPONENTS Widgets Concurrent)

add_library(qiyi_presentation STATIC
    src/viewmodels/screen_view_model.cpp src/viewmodels/screen_view_model.h
    src/backend_gateway.h
    src/models/local_resources.cpp src/models/local_resources.h
    src/viewmodels/desktop_view_model.cpp src/viewmodels/desktop_view_model.h
    src/viewmodels/memory_view_model.cpp src/viewmodels/memory_view_model.h
    src/viewmodels/theme_view_model.cpp src/viewmodels/theme_view_model.h)
target_link_libraries(qiyi_presentation PUBLIC Qt6::Core)
target_include_directories(qiyi_presentation PUBLIC src)

add_library(qiyi_qt_ui STATIC
    src/screen_panel.cpp src/screen_panel.h
    src/screen_input_view.cpp src/screen_input_view.h
    src/ui_theme.cpp src/ui_theme.h
    src/image_preview.cpp src/image_preview.h
    src/backend_client.cpp src/backend_client.h
    src/memory_panel.cpp src/memory_panel.h
    src/main_window.cpp src/main_window.h)
target_link_libraries(qiyi_qt_ui PUBLIC Qt6::Widgets qiyi_presentation PRIVATE Qt6::Concurrent)
target_include_directories(qiyi_qt_ui PUBLIC src)
if(MSVC)
    target_compile_options(qiyi_qt_ui PRIVATE /W4 /utf-8)
else()
    target_compile_options(qiyi_qt_ui PRIVATE -Wall -Wextra -Wpedantic)
endif()

qt_add_executable(Qiyi MACOSX_BUNDLE WIN32 src/main.cpp)
target_link_libraries(Qiyi PRIVATE qiyi_qt_ui)
set_target_properties(Qiyi PROPERTIES
    MACOSX_BUNDLE_BUNDLE_NAME "Qiyi"
    MACOSX_BUNDLE_GUI_IDENTIFIER "local.qiyi.desktop"
    MACOSX_BUNDLE_SHORT_VERSION_STRING "0.3.0")

if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    configure_file(platform/linux/wayland-screen.py wayland-screen.py COPYONLY)
    find_package(Qt6 REQUIRED COMPONENTS DBus)
    find_package(X11 REQUIRED COMPONENTS Xcomposite Xext)
    qt_add_executable(qiyi-linux-platform
        platform/linux/main.cpp platform/linux/portal.cpp platform/linux/portal.h
        platform/linux/gnome_window_capture.cpp platform/linux/gnome_window_capture.h
        platform/linux/x11_desktop.cpp platform/linux/x11_desktop.h)
    target_link_libraries(qiyi-linux-platform PRIVATE Qt6::Gui Qt6::DBus X11::X11 X11::Xcomposite X11::Xext)
    target_compile_options(qiyi-linux-platform PRIVATE -Wall -Wextra -Wpedantic)
endif()

include(CTest)
if(BUILD_TESTING)
    find_package(Qt6 REQUIRED COMPONENTS Test Network)
    qt_add_executable(qiyi_viewmodel_tests tests/test_viewmodels.cpp)
    target_link_libraries(qiyi_viewmodel_tests PRIVATE qiyi_presentation Qt6::Test)
    add_test(NAME presentation_viewmodels COMMAND qiyi_viewmodel_tests)
    qt_add_executable(qiyi_qt_tests tests/test_frontend.cpp)
    target_link_libraries(qiyi_qt_tests PRIVATE qiyi_qt_ui Qt6::Test Qt6::Network)
    add_test(NAME qt_frontend COMMAND qiyi_qt_tests -platform offscreen)
    if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
        find_program(DBUS_RUN_SESSION dbus-run-session REQUIRED)
        qt_add_executable(qiyi_linux_platform_tests tests/test_linux_platform.cpp)
        target_link_libraries(qiyi_linux_platform_tests PRIVATE Qt6::Test Qt6::Gui Qt6::DBus X11::X11 X11::Xcomposite)
        add_dependencies(qiyi_linux_platform_tests qiyi-linux-platform)
        add_test(NAME linux_platform COMMAND ${DBUS_RUN_SESSION} -- $<TARGET_FILE:qiyi_linux_platform_tests>)
    endif()
endif()
