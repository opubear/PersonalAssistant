#include "x11_desktop.h"
#include <QBuffer>
#include <QImage>
#include <QRect>
#include <QScopeGuard>
#include <QSocketNotifier>
#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/keysym.h>
#include <X11/extensions/Xcomposite.h>
#include <X11/extensions/shape.h>
#include <memory>
#include <stdexcept>

namespace {
int lastError = 0;
int recordError(Display *, XErrorEvent *event) { lastError = event->error_code; return 0; }
void fail(const char *message) { throw std::runtime_error(message); }
int colorChannel(unsigned long pixel, unsigned long mask) {
    if (!mask) return 0;
    while (!(mask & 1)) { mask >>= 1; pixel >>= 1; }
    return int((pixel & mask) * 255 / mask);
}

// Each helper has its own display connection and executes on one Qt thread.
class ErrorScope {
public:
    explicit ErrorScope(Display *display) : display_(display) {
        XSync(display_, False); lastError = 0; previous_ = XSetErrorHandler(recordError);
    }
    ~ErrorScope() { XSync(display_, False); XSetErrorHandler(previous_); }
    bool ok() { XSync(display_, False); return lastError == 0; }
private:
    Display *display_;
    XErrorHandler previous_;
};
Pixmap windowPixmap(Display *display, Window window) {
    ErrorScope errors(display);
    const auto pixmap = XCompositeNameWindowPixmap(display, window);
    return errors.ok() ? pixmap : None;
}
bool compositeAvailable(Display *display) {
    if (!display) return false;
    int eventBase, errorBase, major = 0, minor = 0;
    return XCompositeQueryExtension(display, &eventBase, &errorBase) &&
        XCompositeQueryVersion(display, &major, &minor) && (major > 0 || minor >= 2);
}
bool managedClient(Display *display, Window window) {
    const auto state = XInternAtom(display, "WM_STATE", True);
    if (state == None) return false;
    Atom type; int format; unsigned long count, remaining; unsigned char *data = nullptr;
    ErrorScope errors(display);
    const auto result = XGetWindowProperty(display, window, state, 0, 2, False, AnyPropertyType,
                                           &type, &format, &count, &remaining, &data);
    const auto release = qScopeGuard([&] { if (data) XFree(data); });
    if (!errors.ok() || result != Success) fail("无法识别聚焦客户窗口。");
    if (type == None) return false;
    if (type != state || format != 32 || count != 2 || remaining != 0)
        fail("聚焦窗口的 WM_STATE 无效，无法确定截图对象。");
    return true;
}
void requireUnmanagedWindow(Display *display, Window window) {
    const auto manager = XInternAtom(display, ("WM_S" + QByteArray::number(DefaultScreen(display))).constData(), True);
    if (manager != None && XGetSelectionOwner(display, manager) != None)
        fail("窗口管理器未提供可识别的聚焦客户窗口，未截取管理窗框。");
    QList<Window> remaining{window};
    for (int visited = 0; !remaining.isEmpty() && visited < 256; ++visited) {
        const auto candidate = remaining.takeLast();
        if (managedClient(display, candidate)) fail("聚焦管理框包含其他客户窗口，无法确定独立截图对象。");
        Window root, parent, *children = nullptr; unsigned int count = 0;
        ErrorScope errors(display);
        const auto found = XQueryTree(display, candidate, &root, &parent, &children, &count);
        const auto release = qScopeGuard([&] { if (children) XFree(children); });
        if (!found || !errors.ok()) fail("聚焦窗口已关闭，未截取其他窗口。");
        if (count > 256 || remaining.size() + count > 256) fail("无法可靠识别聚焦窗口层级。");
        for (unsigned int index = 0; index < count; ++index) remaining.append(children[index]);
    }
    if (!remaining.isEmpty()) fail("无法可靠识别聚焦窗口层级。");
}
void requireExclusiveClientArea(Display *display, Window target, Window source, const XWindowAttributes &targetAttributes) {
    if (target == source) return;
    auto channels = targetAttributes.visual->red_mask | targetAttributes.visual->green_mask | targetAttributes.visual->blue_mask;
    int colorBits = 0;
    for (; channels; channels &= channels - 1) ++colorBits;
    if (colorBits < targetAttributes.depth) fail("透明客户区无法从父窗框中安全隔离，未截取其他窗口。");
    int shapeEvent, shapeError;
    const bool hasShape = XShapeQueryExtension(display, &shapeEvent, &shapeError);
    auto current = target;
    for (int level = 0; level < 64; ++level) {
        if (hasShape) {
            Bool boundingShaped, clipShaped; int x, y, clipX, clipY; unsigned int w, h, clipW, clipH;
            if (!XShapeQueryExtents(display, current, &boundingShaped, &x, &y, &w, &h,
                                    &clipShaped, &clipX, &clipY, &clipW, &clipH) || boundingShaped || clipShaped)
                fail("非矩形客户区无法从父窗框中安全隔离，未截取其他窗口。");
        }
        if (current == source) return;
        Window root, parent, *children = nullptr; unsigned int count = 0;
        if (!XQueryTree(display, current, &root, &parent, &children, &count)) fail("无法校验客户区层级。");
        if (children) XFree(children);
        if (parent == root || parent == None) fail("客户区层级发生变化，请重试。");
        XWindowAttributes parentAttributes{}; Window child; int targetX, targetY;
        if (!XGetWindowAttributes(display, parent, &parentAttributes) ||
            !XTranslateCoordinates(display, target, parent, 0, 0, &targetX, &targetY, &child)) fail("无法校验客户区位置。");
        const QRect area(targetX, targetY, targetAttributes.width, targetAttributes.height);
        if (!QRect(0, 0, parentAttributes.width, parentAttributes.height).contains(area))
            fail("客户区被父窗框裁剪，无法保证截图内容独立。");
        if (!XQueryTree(display, parent, &root, &child, &children, &count)) fail("无法校验父窗框内容。");
        const auto freeChildren = qScopeGuard([&] { if (children) XFree(children); });
        for (unsigned int index = 0; index < count; ++index) {
            if (children[index] == current) continue;
            XWindowAttributes sibling{};
            if (!XGetWindowAttributes(display, children[index], &sibling)) fail("无法校验兄弟窗口。");
            if (sibling.c_class != InputOutput || sibling.map_state != IsViewable) continue;
            const QRect bounds(sibling.x, sibling.y, sibling.width + 2 * sibling.border_width, sibling.height + 2 * sibling.border_width);
            if (bounds.intersects(area)) fail("客户区与兄弟窗口重叠，无法安全隔离截图。");
        }
        current = parent;
    }
    fail("客户区层级过深，无法安全隔离截图。");
}
}

struct X11Desktop::Native {
    Display *display = XOpenDisplay(nullptr);
    Window root = display ? DefaultRootWindow(display) : 0;
    KeyCode key = 0;
    QList<unsigned int> modifiers;
};

X11Desktop::X11Desktop(QObject *parent) : QObject(parent), native_(new Native) {}
X11Desktop::~X11Desktop() {
    if (native_->display) {
        for (auto modifiers : native_->modifiers) XUngrabKey(native_->display, native_->key, modifiers, native_->root);
        XCloseDisplay(native_->display);
    }
    delete native_;
}
bool X11Desktop::available() const { return native_->display != nullptr; }
bool X11Desktop::captureAvailable() const { return compositeAvailable(native_->display); }

QJsonObject X11Desktop::focusedWindow() {
    if (!available()) fail("无法连接 X11 桌面，请检查 DISPLAY 与 XAUTHORITY。");
    auto display = native_->display;
    ErrorScope errors(display);
    Atom type; int format; unsigned long count, remaining; unsigned char *data = nullptr;
    Window window = 0;
    const auto active = XInternAtom(display, "_NET_ACTIVE_WINDOW", True);
    if (active != None && XGetWindowProperty(display, native_->root, active, 0, 1, False, XA_WINDOW,
                                             &type, &format, &count, &remaining, &data) == Success) {
        if (type == XA_WINDOW && format == 32 && count == 1) window = *reinterpret_cast<Window *>(data);
        if (data) XFree(data);
    }
    if (!window) {
        int revert;
        XGetInputFocus(display, &window, &revert);
        bool identifiedClient = false, reachedTop = false;
        // Without EWMH, locate the ICCCM client before reaching its manager's
        // frame. A frame can contain several independent applications.
        for (int depth = 0; depth < 64 && window != None && window != PointerRoot && window != native_->root; ++depth) {
            if (managedClient(display, window)) { identifiedClient = true; break; }
            Window root, parent, *children = nullptr;
            unsigned int childrenCount = 0;
            const auto found = XQueryTree(display, window, &root, &parent, &children, &childrenCount);
            if (children) XFree(children);
            if (!found || !errors.ok()) fail("聚焦窗口已关闭，未截取其他窗口。");
            if (parent == native_->root || parent == None) { reachedTop = true; break; }
            window = parent;
        }
        if (!identifiedClient && window != None && window != PointerRoot && window != native_->root) {
            if (!reachedTop) fail("无法可靠识别聚焦客户窗口层级。");
            requireUnmanagedWindow(display, window);
        }
    }
    if (window == None || window == PointerRoot || window == native_->root) fail("当前没有可截图的聚焦窗口。");
    QString appName = "Window";
    XClassHint hint{};
    if (XGetClassHint(display, window, &hint)) {
        if (hint.res_class) appName = QString::fromLocal8Bit(hint.res_class);
        if (hint.res_name) XFree(hint.res_name);
        if (hint.res_class) XFree(hint.res_class);
    }
    if (!errors.ok()) fail("聚焦窗口已关闭，未截取其他窗口。");
    return {{"window", QString::number(window)}, {"appName", appName}};
}

QJsonObject X11Desktop::capture(const QString &value) {
    if (!available()) fail("无法连接 X11 桌面。");
    bool valid = false;
    const auto window = value.toULong(&valid);
    if (!valid || window == None || window == PointerRoot || window == native_->root) fail("截图窗口 ID 无效。");
    // Keep hierarchy/visibility checks and the pixel read in one server snapshot.
    XGrabServer(native_->display);
    auto releaseServer = qScopeGuard([&] { XUngrabServer(native_->display); XFlush(native_->display); });
    XWindowAttributes attributes{};
    {
        ErrorScope errors(native_->display);
        const auto found = XGetWindowAttributes(native_->display, window, &attributes);
        if (!errors.ok() || !found || attributes.map_state != IsViewable) fail("目标窗口已关闭或不可见，未截取其他窗口。");
    }
    if (attributes.c_class != InputOutput || !attributes.visual) fail("目标窗口没有可截图的图像内容。");
    if (attributes.width <= 0 || attributes.height <= 0 || qint64(attributes.width) * attributes.height > 64000000)
        fail("目标窗口尺寸无效或过大。");
    ErrorScope errors(native_->display);
    if (!captureAvailable())
        fail("当前 X11 桌面缺少 Composite 窗口截图能力。");
    // Only an existing compositor's backing store has reliable obscured
    // pixels. Redirecting an already covered window now cannot recover them.
    auto source = window;
    auto pixmap = windowPixmap(native_->display, source);
    // Reparenting window managers redirect the outer frame rather than the
    // EWMH client window. Only proven-exclusive opaque client areas may use it.
    for (int level = 0; !pixmap && level < 64; ++level) {
        Window root, parent, *children = nullptr; unsigned int count = 0;
        {
            ErrorScope treeErrors(native_->display);
            const auto found = XQueryTree(native_->display, source, &root, &parent, &children, &count);
            if (children) XFree(children);
            if (!found || !treeErrors.ok()) fail("目标窗口已关闭，未截取其他窗口。");
        }
        if (parent == None || parent == native_->root) break;
        source = parent;
        pixmap = windowPixmap(native_->display, source);
    }
    if (!pixmap) fail("无法读取目标窗口的独立内容，请启用桌面合成器后重试；未截取屏幕或其他窗口。");
    const auto releasePixmap = qScopeGuard([&] { XFreePixmap(native_->display, pixmap); });
    // A failed probe is expected; reset the X error state before actual reads.
    ErrorScope imageErrors(native_->display);
    requireExclusiveClientArea(native_->display, window, source, attributes);
    if (!imageErrors.ok()) fail("无法保证窗口截图内容独立。");
    Window root; int x, y; unsigned int width, height, border, depth;
    if (!XGetGeometry(native_->display, pixmap, &root, &x, &y, &width, &height, &border, &depth) ||
        !imageErrors.ok() || !width || !height || quint64(width) * height > 64000000)
        fail("目标窗口截图尺寸无效或过大。");
    XWindowAttributes sourceAttributes{}; Window child;
    if (!XGetWindowAttributes(native_->display, source, &sourceAttributes) ||
        !XTranslateCoordinates(native_->display, window, source, 0, 0, &x, &y, &child) || !imageErrors.ok())
        fail("目标窗口已关闭，未截取其他窗口。");
    x += sourceAttributes.border_width; y += sourceAttributes.border_width;
    if (x < 0 || y < 0 || quint64(x) + attributes.width > width || quint64(y) + attributes.height > height)
        fail("目标窗口位置发生变化，请重试。");
    if (sourceAttributes.visual->c_class != TrueColor) fail("目标窗口的颜色格式不支持独立截图。");
    const auto destroyImage = [](XImage *image) { if (image) XDestroyImage(image); };
    std::unique_ptr<XImage, decltype(destroyImage)> pixels(
        XGetImage(native_->display, pixmap, x, y, attributes.width, attributes.height, AllPlanes, ZPixmap), destroyImage);
    if (!pixels || !imageErrors.ok()) fail("无法读取目标窗口的像素。");
    XUngrabServer(native_->display); XFlush(native_->display); releaseServer.dismiss();
    width = attributes.width; height = attributes.height;
    QImage image(int(width), int(height), QImage::Format_RGB32);
    if (image.isNull()) fail("无法分配窗口截图内存。");
    for (unsigned int row = 0; row < height; ++row) {
        auto *output = reinterpret_cast<QRgb *>(image.scanLine(int(row)));
        for (unsigned int column = 0; column < width; ++column) {
            const auto pixel = XGetPixel(pixels.get(), int(column), int(row));
            output[column] = qRgb(colorChannel(pixel, sourceAttributes.visual->red_mask),
                                 colorChannel(pixel, sourceAttributes.visual->green_mask),
                                 colorChannel(pixel, sourceAttributes.visual->blue_mask));
        }
    }
    QByteArray png;
    QBuffer buffer(&png);
    buffer.open(QIODevice::WriteOnly);
    if (image.isNull() || !image.save(&buffer, "PNG") || png.size() > 20 * 1024 * 1024) fail("窗口截图失败或图片超过 20 MB。");
    return {{"png", QString::fromLatin1(png.toBase64())}};
}

void X11Desktop::watchShortcut(const std::function<void(const QJsonObject &)> &emitRecord) {
    if (!available()) fail("无法连接 X11 桌面以注册快捷键。");
    auto display = native_->display;
    native_->key = XKeysymToKeycode(display, XK_s);
    if (!native_->key) fail("当前键盘布局没有 S 键。");
    unsigned int numLock = 0;
    const auto numCode = XKeysymToKeycode(display, XK_Num_Lock);
    if (auto mapping = XGetModifierMapping(display)) {
        for (int modifier = 0; modifier < 8; ++modifier)
            for (int slot = 0; slot < mapping->max_keypermod; ++slot)
                if (numCode && mapping->modifiermap[modifier * mapping->max_keypermod + slot] == numCode) numLock |= 1u << modifier;
        XFreeModifiermap(mapping);
    }
    const auto base = unsigned(ControlMask | Mod1Mask);
    native_->modifiers = {base, base | LockMask, base | numLock, base | numLock | LockMask};
    {
        ErrorScope errors(display);
        for (auto modifiers : native_->modifiers) XGrabKey(display, native_->key, modifiers, native_->root, False, GrabModeAsync, GrabModeAsync);
        if (!errors.ok()) fail("Ctrl+Alt+S 已被其他程序占用；仍可使用界面的截图按钮。");
    }
    auto notifier = new QSocketNotifier(ConnectionNumber(display), QSocketNotifier::Read, this);
    connect(notifier, &QSocketNotifier::activated, this, [this, emitRecord] {
        while (XPending(native_->display)) {
            XEvent event;
            XNextEvent(native_->display, &event);
            if (event.type == KeyPress && event.xkey.keycode == native_->key) {
                try {
                    // Pin the native target before the event crosses into Node.
                    auto target = focusedWindow();
                    target.insert("event", "shortcut");
                    emitRecord(target);
                } catch (const std::exception &error) {
                    emitRecord({{"event", "warning"}, {"message", QString::fromUtf8(error.what())}});
                }
            }
        }
    });
    emitRecord({{"event", "ready"}, {"label", "Ctrl+Alt+S"}});
}
