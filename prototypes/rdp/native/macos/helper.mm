// TermDesk isolated FreeRDP prototype. No AppKit window is created.
// All FreeRDP calls except the documented abort operation run on one worker.
#import <Foundation/Foundation.h>

#include <freerdp/freerdp.h>
#include <freerdp/client/channels.h>
#include <freerdp/client/disp.h>
#include <freerdp/client/rdpdr.h>
#include <freerdp/client/cmdline.h>
#include <freerdp/channels/drdynvc.h>
#include <freerdp/gdi/gdi.h>
#include <freerdp/gdi/gfx.h>
#include <freerdp/multitransport.h>
#include <freerdp/version.h>
#include <winpr/synch.h>
#include <winpr/crt.h>
#include <winpr/wlog.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <vector>
#include <cerrno>
#include <csignal>
#include <fcntl.h>
#include <poll.h>
#include <unistd.h>
#include "clipboard_bridge.hpp"

namespace {
constexpr int kMaxWidth = 3840, kMaxHeight = 2160;
constexpr size_t kMaxLine = 65536, kMaxQueue = 1024;
int protocolFd = -1;
std::mutex outputMutex;
std::atomic<bool> stopping{false};

bool writeAll(const void* ptr, size_t count) {
  const auto* p = static_cast<const uint8_t*>(ptr);
  while (count) {
    const ssize_t n = write(protocolFd, p, count);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      // A hidden/stalled renderer must not prevent EOF from releasing a session.
      if (stopping) return false;
      pollfd descriptor{protocolFd, POLLOUT, 0};
      if (poll(&descriptor, 1, 50) < 0 && errno != EINTR) { stopping = true; return false; }
      continue;
    }
    if (n <= 0) { stopping = true; return false; }
    p += n; count -= static_cast<size_t>(n);
  }
  return true;
}

bool emit(NSDictionary* fields, const uint8_t* pixels = nullptr, size_t length = 0) {
  @autoreleasepool {
    NSMutableDictionary* h = [fields mutableCopy];
    h[@"bytes"] = @(length);
    NSData* json = [NSJSONSerialization dataWithJSONObject:h options:0 error:nil];
    if (!json || json.length > 65536) return false;
    const uint32_t n = static_cast<uint32_t>(json.length);
    const uint8_t prefix[4] = {uint8_t(n >> 24), uint8_t(n >> 16), uint8_t(n >> 8), uint8_t(n)};
    std::lock_guard<std::mutex> guard(outputMutex);
    return writeAll(prefix, 4) && writeAll(json.bytes, json.length) &&
           (!length || writeAll(pixels, length));
  }
}

#include "file_channel.hpp"

void state(NSString* value) { emit(@{@"type": @"state", @"state": value}); }
void smartcardResult(BOOL attach, BOOL success) {
  @autoreleasepool {
    emit(@{@"type": @"smartcard-result", @"attach": @(attach != FALSE), @"success": @(success != FALSE)});
  }
}
void error(NSString* code, NSString* message) {
  emit(@{@"type": @"error", @"code": code, @"message": message});
}
bool stringField(NSDictionary* d, NSString* key) { return [d[key] isKindOfClass:NSString.class]; }
bool numberField(NSDictionary* d, NSString* key) { return [d[key] isKindOfClass:NSNumber.class]; }

double displayScale(NSDictionary* fields) {
  const double scale = [fields[@"scaleFactor"] doubleValue];
  return std::isfinite(scale) ? std::clamp(scale, 1.0, 5.0) : 1.0;
}

struct DisplaySize {
  int width, height, desktopScale;
  int deviceScale() const { return desktopScale >= 180 ? 180 : desktopScale >= 140 ? 140 : 100; }
};

DisplaySize fitDisplay(int width, int height, double density, uint64_t area = uint64_t(kMaxWidth) * kMaxHeight) {
  const double scale = std::min({density, double(kMaxWidth) / width, double(kMaxHeight) / height,
                                 std::sqrt(double(area) / (double(width) * height))});
  return {int(width * scale) & ~1, int(height * scale), std::max(100, int(std::lround(scale * 100)))};
}

struct Rect {
  int x = 0, y = 0, w = 0, h = 0;
  bool empty() const { return w <= 0 || h <= 0; }
  void add(Rect r, int width, int height) {
    const int right = std::clamp(r.x + r.w, 0, width);
    const int bottom = std::clamp(r.y + r.h, 0, height);
    r.x = std::clamp(r.x, 0, width); r.y = std::clamp(r.y, 0, height);
    r.w = right - r.x; r.h = bottom - r.y;
    if (r.empty()) return;
    if (empty()) { *this = r; return; }
    const int rx = std::max(x + w, r.x + r.w), by = std::max(y + h, r.y + r.h);
    x = std::min(x, r.x); y = std::min(y, r.y); w = rx - x; h = by - y;
  }
};

class Session;
struct Context { rdpContext base; Session* session; };
Session* from(rdpContext* c) { return reinterpret_cast<Context*>(c)->session; }

// FreeRDP holds this recursive lock while painting and replacing the GDI buffer.
struct PaintLock {
  rdpUpdate* update;
  explicit PaintLock(freerdp* client) : update(client ? client->context->update : nullptr) {
    if (update) rdp_update_lock(update);
  }
  ~PaintLock() { if (update) rdp_update_unlock(update); }
};

class Session {
 public:
  std::mutex queueMutex, instanceMutex, certificateMutex;
  std::condition_variable queued, certificateDecision;
  std::deque<std::string> commands;
  freerdp* instance = nullptr;
  std::string pendingFingerprint;
  bool certificateAnswered = false, certificateAccepted = false, certificateRejected = false;
  bool visible = false, focused = false, locked = false, connected = false, started = false;
  bool synthetic = false, automatic = true;
  int width = 0, height = 0, lastTunnelState = -1;
  uint64_t seq = 0, inFlight = 0;
  Rect dirty;
  std::set<std::pair<uint16_t, bool>> keys;
  uint16_t pointerButtons = 0;
  std::vector<uint8_t> fixture;
  std::string runtimeDirectory;
  // The display channel dispatches its capability callback on a FreeRDP thread.
  std::mutex displayMutex;
  DispClientContext* display = nullptr;
  uint64_t displayArea = 0;
  int viewportWidth = 0, viewportHeight = 0, sentWidth = 0, sentHeight = 0;
  double viewportDensity = 1.0;
  int sentScale = 0, initialScale = 100;
  std::chrono::steady_clock::time_point resizeAfter;

  void bindDisplay(DispClientContext* channel) {
    std::lock_guard<std::mutex> guard(displayMutex);
    display = channel;
    displayArea = 0;
    sentWidth = sentHeight = sentScale = 0;
    if (!channel) return;
    channel->custom = this;
    channel->DisplayControlCaps = [](DispClientContext* ctx, UINT32 count, UINT32 a, UINT32 b) -> UINT {
      auto* session = static_cast<Session*>(ctx->custom);
      std::lock_guard<std::mutex> lock(session->displayMutex);
      if (session->display == ctx) session->displayArea = count ? uint64_t(a) * b : 0;
      return CHANNEL_RC_OK;
    };
  }

  void setViewport(NSDictionary* rect) {
    if (![rect isKindOfClass:[NSDictionary class]] || !numberField(rect, @"width") || !numberField(rect, @"height")) return;
    const int w = [rect[@"width"] intValue], h = [rect[@"height"] intValue];
    const double density = displayScale(rect);
    if (w == viewportWidth && h == viewportHeight && density == viewportDensity) return;
    viewportDensity = density;
    viewportWidth = w;
    viewportHeight = h;
    resizeAfter = std::chrono::steady_clock::now() + std::chrono::milliseconds(250);
  }

  void updateDisplay() {
    if (!visible || locked || !connected || viewportWidth < 200 || viewportHeight < 200 ||
        std::chrono::steady_clock::now() < resizeAfter) return;
    const auto [currentWidth, currentHeight] = desktopSize();
    std::lock_guard<std::mutex> lock(displayMutex);
    if (!display || !displayArea) return;
    const auto target = fitDisplay(viewportWidth, viewportHeight, viewportDensity, displayArea);
    const int w = target.width, h = target.height;
    if (w < 200 || h < 200 || (w == sentWidth && h == sentHeight && target.desktopScale == sentScale)) return;
    const int previousScale = sentScale ? sentScale : initialScale;
    sentWidth = w;
    sentHeight = h;
    sentScale = target.desktopScale;
    if (w == currentWidth && h == currentHeight && target.desktopScale == previousScale) return;
    DISPLAY_CONTROL_MONITOR_LAYOUT layout{};
    layout.Flags = DISPLAY_CONTROL_MONITOR_PRIMARY;
    layout.Width = w;
    layout.Height = h;
    layout.DesktopScaleFactor = target.desktopScale;
    layout.DeviceScaleFactor = target.deviceScale();
    const UINT result = display->SendMonitorLayout(display, 1, &layout);
    if (result != CHANNEL_RC_OK) emit(@{@"type": @"resize", @"width": @(currentWidth), @"height": @(currentHeight), @"dynamic": @NO});
  }

  bool clipboardRequested = false;
  tdclip::ClipboardBridge clipboard{[](NSDictionary* event) { return emit(event); }};

  // Clipboard authorization is issued by the main process. A local toolbar
  // action or Finder paste can legitimately own focus during a transaction.
  void syncClipboard() { clipboard.setEnabled(clipboardRequested && connected && !locked); }

  void abort() {
    stopping = true; queued.notify_all(); certificateDecision.notify_all();
    std::lock_guard<std::mutex> lock(instanceMutex);
    if (instance && instance->context) (void)freerdp_abort_connect_context(instance->context);
  }

  void submit(NSDictionary* message, const std::string& line) {
    if ([message[@"type"] isEqual:@"disconnect"]) { abort(); return; }
    if ([message[@"type"] isEqual:@"certificate-decision"]) {
      std::lock_guard<std::mutex> lock(certificateMutex);
      if (stringField(message, @"fingerprint") && numberField(message, @"accept") &&
          pendingFingerprint == [message[@"fingerprint"] UTF8String]) {
        certificateAnswered = true; certificateAccepted = [message[@"accept"] boolValue];
        certificateDecision.notify_all();
      }
      return;
    }
    std::lock_guard<std::mutex> lock(queueMutex);
    if (commands.size() >= kMaxQueue) {
      error(@"input-overflow", @"Input queue limit exceeded."); abort(); return;
    }
    commands.push_back(line); queued.notify_all();
  }

  DWORD certificate(const char* fingerprint, bool changed) {
    if (!fingerprint) return 0;
    // The default callback supplies the SHA-256 colon-delimited fingerprint,
    // not certificate PEM. Never echo subject, host, credentials, or raw PEM.
    NSString* fp = [NSString stringWithUTF8String:fingerprint];
    if (!fp || fp.length > 128) return 0;
    std::unique_lock<std::mutex> lock(certificateMutex);
    pendingFingerprint = fingerprint; certificateAnswered = false; certificateAccepted = false;
    emit(@{@"type": @"certificate", @"fingerprint": fp, @"changed": @(changed)});
    certificateDecision.wait_for(lock, std::chrono::seconds(30), [&] {
      return stopping || certificateAnswered;
    });
    const bool accept = !stopping && certificateAnswered && certificateAccepted;
    pendingFingerprint.clear(); certificateRejected = !accept;
    if (accept) state(@"connecting");
    return accept ? 2 : 0;  // The main process owns persistent pins; the helper accepts only this session.
  }

  std::pair<int, int> desktopSize() {
    PaintLock lock(instance);
    return {width, height};
  }

  void fullFrame() {
    PaintLock lock(instance);
    dirty = {0, 0, width, height};
  }
  void flushFrame() {
    if (!connected || !visible || locked || inFlight) return;
    Rect r;
    int frameWidth, frameHeight;
    std::vector<uint8_t> payload;
    {
      PaintLock lock(instance);
      if (dirty.empty()) return;
      r = dirty;
      frameWidth = width;
      frameHeight = height;
      rdpGdi* gdi = instance ? instance->context->gdi : nullptr;
      const uint8_t* source = synthetic ? fixture.data() : (gdi ? gdi->primary_buffer : nullptr);
      const size_t sourceStride = synthetic ? size_t(width) * 4 : (gdi ? gdi->stride : 0);
      if (!source || !sourceStride) return;
      payload.resize(size_t(r.w) * r.h * 4);
      for (int y = 0; y < r.h; ++y)
        memcpy(payload.data() + size_t(y) * r.w * 4,
               source + size_t(r.y + y) * sourceStride + size_t(r.x) * 4, size_t(r.w) * 4);
      dirty = {};
    }
    inFlight = ++seq;
    emit(@{@"type": @"frame", @"seq": @(seq),
           @"rect": @{@"x": @(r.x), @"y": @(r.y), @"width": @(r.w), @"height": @(r.h)},
           @"width": @(frameWidth), @"height": @(frameHeight), @"stride": @(r.w * 4), @"format": @"rgba"},
         payload.data(), payload.size());
  }

  void releaseInput() {
    if (connected && instance) {
      for (const auto& key : keys)
        (void)freerdp_input_send_keyboard_event(instance->context->input,
          KBD_FLAGS_RELEASE | (key.second ? KBD_FLAGS_EXTENDED : 0), key.first);
      for (uint16_t button : {PTR_FLAGS_BUTTON1, PTR_FLAGS_BUTTON2, PTR_FLAGS_BUTTON3})
        if (pointerButtons & button)
          (void)freerdp_input_send_mouse_event(instance->context->input, button, 0, 0);
    }
    keys.clear(); pointerButtons = 0;
  }

  void reportTransport(bool automatic) {
    const auto tunnel = automatic ? freerdp_multitransport_get_tunnel_state(
      instance->context, TUNNELTYPE_UDPFECR) : FREERDP_MULTITRANSPORT_TUNNEL_NONE;
    if (lastTunnelState == int(tunnel)) return;
    lastTunnelState = int(tunnel);
    emit(@{@"type": @"transport", @"requested": automatic ? @"auto" : @"tcp",
           @"actual": tunnel == FREERDP_MULTITRANSPORT_TUNNEL_READY ? @"tcp+udp" : @"tcp",
           @"udpNegotiated": @(tunnel == FREERDP_MULTITRANSPORT_TUNNEL_READY),
           @"udpState": tunnel == FREERDP_MULTITRANSPORT_TUNNEL_PENDING ? @"pending" :
                         tunnel == FREERDP_MULTITRANSPORT_TUNNEL_READY ? @"ready" : @"none",
           @"rttMs": NSNull.null});
  }

  FileChannel files;
  PublicKeyChannel publicKeys;
  LoginChannel login;
  RdpdrClientContext* devices = nullptr;
  void handle(NSDictionary* m) {
    NSString* type = m[@"type"];
    if ([type isEqual:@"smartcard-share"]) {
      const BOOL attach = m[@"enabled"] == (__bridge id)kCFBooleanTrue;
      if (!connected || !devices || !devices->SetSmartcard || (attach && (locked || !visible)) ||
          !devices->SetSmartcard(devices, attach)) smartcardResult(attach, FALSE);
    } else if ([type isEqual:@"file-channel"]) {
      if (!locked && connected && stringField(m, @"packet")) files.sendPacket(m[@"packet"]);
    } else if ([type isEqual:@"login-response"]) {
      if (!locked && visible && connected && stringField(m, @"packet")) login.sendPacket(m[@"packet"]);
    } else if ([type isEqual:@"public-key-response"]) {
      if (!locked && visible && connected && stringField(m, @"packet")) publicKeys.sendPacket(m[@"packet"]);
    } else if ([type isEqual:@"frame-ack"]) {
      if (numberField(m, @"seq") && [m[@"seq"] unsignedLongLongValue] == inFlight) inFlight = 0;
    } else if ([type isEqual:@"bounds"]) {
      const bool oldVisible = visible;
      if (numberField(m, @"visible")) visible = [m[@"visible"] boolValue];
      if (numberField(m, @"focused")) focused = [m[@"focused"] boolValue];
      if (visible) setViewport(m[@"rect"]);
      if (!visible || !focused) releaseInput();
      if (!oldVisible && visible) fullFrame();
      syncClipboard();
    } else if ([type isEqual:@"suspend"]) {
      if (numberField(m, @"locked")) {
        const bool wasLocked = locked; locked = [m[@"locked"] boolValue];
        if (locked) releaseInput();
        if (wasLocked && !locked) fullFrame();
        clipboard.setLocked(locked); syncClipboard();
      }
    } else if ([type isEqual:@"clipboard-enable"]) {
      if (numberField(m, @"enabled")) clipboardRequested = [m[@"enabled"] boolValue];
      syncClipboard();
    } else if ([type isEqual:@"clipboard-set"] || [type isEqual:@"clipboard-files-request"] ||
               [type isEqual:@"clipboard-copy-intent"] || [type isEqual:@"clipboard-cancel"]) {
      (void)clipboard.command(m);
    } else if ([type isEqual:@"release-input"]) releaseInput();
    else if ([type isEqual:@"resize"]) {
      // This legacy command requests a repaint. Bounds drive display control.
      const auto [w, h] = desktopSize();
      fullFrame();
      emit(@{@"type": @"resize", @"width": @(w), @"height": @(h), @"dynamic": @NO});
    } else if ([type isEqual:@"input"] && connected && visible && focused && !locked && instance) {
      if ([m[@"kind"] isEqual:@"text"]) {
        NSString* text = m[@"text"];
        if (!tdclip::validText(text)) { error(@"invalid-text-input", @"Invalid text input."); return; }
        // Commit IME text as UTF-16 code units, including surrogate pairs.
        releaseInput();
        for (NSUInteger index = 0; index < text.length; ++index) {
          const unichar code = [text characterAtIndex:index];
          if (!freerdp_input_send_unicode_keyboard_event(instance->context->input, KBD_FLAGS_DOWN, code) ||
              !freerdp_input_send_unicode_keyboard_event(instance->context->input, KBD_FLAGS_RELEASE, code)) {
            error(@"text-input-failed", @"Text input was rejected by the peer."); break;
          }
        }
      } else if ([m[@"kind"] isEqual:@"key"] && numberField(m, @"scanCode") && numberField(m, @"down")) {
        const int code = [m[@"scanCode"] intValue];
        const bool down = [m[@"down"] boolValue];
        const bool extended = numberField(m, @"extended") && [m[@"extended"] boolValue];
        if (code < 1 || code > 255) return;
        const auto key = std::make_pair(uint16_t(code), extended);
        if (down) keys.insert(key); else keys.erase(key);
        (void)freerdp_input_send_keyboard_event(instance->context->input,
          (down ? KBD_FLAGS_DOWN : KBD_FLAGS_RELEASE) | (extended ? KBD_FLAGS_EXTENDED : 0), code);
      } else if ([m[@"kind"] isEqual:@"pointer"] && numberField(m, @"flags") &&
                 numberField(m, @"x") && numberField(m, @"y")) {
        const uint16_t flags = [m[@"flags"] unsignedShortValue];
        // Only ordinary pointer/wheel/button bits; extended input has a different API.
        const uint16_t allowed = PTR_FLAGS_WHEEL | PTR_FLAGS_HWHEEL | PTR_FLAGS_WHEEL_NEGATIVE |
          PTR_FLAGS_MOVE | PTR_FLAGS_DOWN | PTR_FLAGS_BUTTON1 | PTR_FLAGS_BUTTON2 | PTR_FLAGS_BUTTON3 | 0xff;
        if (flags & ~allowed) return;
        // FreeRDP updates this setting from the peer's negotiated input caps.
        // Ordinary vertical wheel packets do not require the HWHEEL capability.
        if ((flags & PTR_FLAGS_HWHEEL) && !freerdp_settings_get_bool(
              instance->context->settings, FreeRDP_HasHorizontalWheel)) return;
        const uint16_t buttons = flags & (PTR_FLAGS_BUTTON1 | PTR_FLAGS_BUTTON2 | PTR_FLAGS_BUTTON3);
        if (flags & PTR_FLAGS_DOWN) pointerButtons |= buttons; else pointerButtons &= ~buttons;
        const auto [desktopWidth, desktopHeight] = desktopSize();
        (void)freerdp_input_send_mouse_event(instance->context->input, flags,
          std::clamp([m[@"x"] intValue], 0, desktopWidth - 1), std::clamp([m[@"y"] intValue], 0, desktopHeight - 1));
      }
    } else if ([type isEqual:@"key"] && ([m[@"action"] isEqual:@"ctrl-alt-del"] || [m[@"action"] isEqual:@"paste"] || [m[@"action"] isEqual:@"paste-plugin"]) &&
               connected && (visible || [m[@"action"] isEqual:@"paste-plugin"]) && !locked && instance) {
      releaseInput();
      rdpInput* input = instance->context->input;
      if ([m[@"action"] isEqual:@"paste"] || [m[@"action"] isEqual:@"paste-plugin"]) {
        (void)freerdp_input_send_keyboard_event(input, KBD_FLAGS_DOWN, 0x1d);
        (void)freerdp_input_send_keyboard_event(input, KBD_FLAGS_DOWN, 0x2f);
        (void)freerdp_input_send_keyboard_event(input, KBD_FLAGS_RELEASE, 0x2f);
        (void)freerdp_input_send_keyboard_event(input, KBD_FLAGS_RELEASE, 0x1d);
        return;
      }
      (void)freerdp_input_send_keyboard_event(input, KBD_FLAGS_DOWN, 0x1d);
      (void)freerdp_input_send_keyboard_event(input, KBD_FLAGS_DOWN, 0x38);
      (void)freerdp_input_send_keyboard_event(input, KBD_FLAGS_DOWN | KBD_FLAGS_EXTENDED, 0x53);
      (void)freerdp_input_send_keyboard_event(input, KBD_FLAGS_RELEASE | KBD_FLAGS_EXTENDED, 0x53);
      (void)freerdp_input_send_keyboard_event(input, KBD_FLAGS_RELEASE, 0x38);
      (void)freerdp_input_send_keyboard_event(input, KBD_FLAGS_RELEASE, 0x1d);
    } else if ([type isEqual:@"self-test-update"] && synthetic) {
      // Test-only operation, unavailable in a real connection process.
      const int x = std::clamp([m[@"x"] intValue], 0, width - 1);
      const int y = std::clamp([m[@"y"] intValue], 0, height - 1);
      uint8_t* p = fixture.data() + (size_t(y) * width + x) * 4;
      p[0] = uint8_t([m[@"red"] intValue]); p[1] = 42; p[2] = 99; p[3] = 255;
      dirty.add({x, y, 1, 1}, width, height);
    }
  }

  void drain() {
    std::deque<std::string> work;
    { std::lock_guard<std::mutex> lock(queueMutex); work.swap(commands); }
    for (const auto& line : work) {
      @autoreleasepool {
        NSData* data = [NSData dataWithBytes:line.data() length:line.size()];
        NSDictionary* m = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if ([m[@"type"] isEqual:@"connect"]) error(@"already-connected", @"Use one helper per session.");
        else handle(m);
      }
    }
  }

  void runSynthetic() {
    width = 8; height = 6; synthetic = true; connected = true; visible = true; focused = true;
    fixture.resize(size_t(width) * height * 4);
    for (int y = 0; y < height; ++y) for (int x = 0; x < width; ++x) {
      uint8_t* p = fixture.data() + (y * width + x) * 4;
      p[0] = uint8_t(x * 20); p[1] = uint8_t(y * 30); p[2] = 80; p[3] = 255;
    }
    state(@"connected"); fullFrame();
    while (!stopping) { drain(); flushFrame(); std::this_thread::sleep_for(std::chrono::milliseconds(5)); }
    state(@"closed");
  }

  void run();
  bool configure(NSDictionary* config);
  bool connect();
};

BOOL beginPaint(rdpContext* c) {
  if (c->gdi && c->gdi->primary && c->gdi->primary->hdc->hwnd)
    c->gdi->primary->hdc->hwnd->invalid->null = TRUE;
  return TRUE;
}
BOOL endPaint(rdpContext* c) {
  if (!c->gdi || !c->gdi->primary || !c->gdi->primary->hdc->hwnd) return TRUE;
  const auto invalid = c->gdi->primary->hdc->hwnd->invalid;
  auto* s = from(c);
  if (invalid && !invalid->null) s->dirty.add({invalid->x, invalid->y, invalid->w, invalid->h}, s->width, s->height);
  return TRUE;
}
BOOL desktopResize(rdpContext* c) {
  auto* s = from(c);
  const auto w = freerdp_settings_get_uint32(c->settings, FreeRDP_DesktopWidth);
  const auto h = freerdp_settings_get_uint32(c->settings, FreeRDP_DesktopHeight);
  if (!w || !h || w > kMaxWidth || h > kMaxHeight) return FALSE;
  if (!gdi_resize(c->gdi, w, h)) return FALSE;
  s->width = int(w); s->height = int(h); s->fullFrame();
  return TRUE;
}
void channelConnected(void* context, const ChannelConnectedEventArgs* e) {
  auto* c = static_cast<rdpContext*>(context);
  if (!strcmp(e->name, RDPDR_SVC_CHANNEL_NAME) && e->pInterface) {
    auto* devices = static_cast<RdpdrClientContext*>(e->pInterface);
    devices->SmartcardResult = smartcardResult;
    from(c)->devices = devices;
  }
  if (!strcmp(e->name, DISP_DVC_CHANNEL_NAME)) from(c)->bindDisplay(static_cast<DispClientContext*>(e->pInterface));
  if (!strcmp(e->name, CLIPRDR_SVC_CHANNEL_NAME)) {
    from(c)->clipboard.attach(static_cast<CliprdrClientContext*>(e->pInterface));
  }
  if (!strcmp(e->name, RDPGFX_DVC_CHANNEL_NAME))
    if (!gdi_graphics_pipeline_init(c->gdi, static_cast<RdpgfxClientContext*>(e->pInterface)))
      (void)freerdp_abort_connect_context(c);
}
void channelDisconnected(void* context, const ChannelDisconnectedEventArgs* e) {
  auto* c = static_cast<rdpContext*>(context);
  if (!strcmp(e->name, RDPDR_SVC_CHANNEL_NAME)) from(c)->devices = nullptr;
  if (!strcmp(e->name, DISP_DVC_CHANNEL_NAME)) from(c)->bindDisplay(nullptr);
  if (!strcmp(e->name, CLIPRDR_SVC_CHANNEL_NAME)) from(c)->clipboard.detach();
  if (c->gdi && !strcmp(e->name, RDPGFX_DVC_CHANNEL_NAME))
    gdi_graphics_pipeline_uninit(c->gdi, static_cast<RdpgfxClientContext*>(e->pInterface));
}
BOOL preConnect(freerdp* i) {
  return PubSub_SubscribeChannelConnected(i->context->pubSub, channelConnected) >= 0 &&
    PubSub_SubscribeChannelDisconnected(i->context->pubSub, channelDisconnected) >= 0;
}
BOOL postConnect(freerdp* i) {
  const auto w = freerdp_settings_get_uint32(i->context->settings, FreeRDP_DesktopWidth);
  const auto h = freerdp_settings_get_uint32(i->context->settings, FreeRDP_DesktopHeight);
  if (!w || !h || w > kMaxWidth || h > kMaxHeight) return FALSE;
  if (!gdi_init(i, PIXEL_FORMAT_RGBA32)) return FALSE;
  i->context->update->BeginPaint = beginPaint;
  i->context->update->EndPaint = endPaint;
  i->context->update->DesktopResize = desktopResize;
  auto* s = from(i->context); s->width = i->context->gdi->width; s->height = i->context->gdi->height;
  s->fullFrame(); return s->width <= kMaxWidth && s->height <= kMaxHeight;
}
void postDisconnect(freerdp* i) {
  PubSub_UnsubscribeChannelConnected(i->context->pubSub, channelConnected);
  PubSub_UnsubscribeChannelDisconnected(i->context->pubSub, channelDisconnected);
  gdi_free(i);
}
DWORD verifyCertificate(freerdp* i, const char*, UINT16, const char*, const char*, const char*,
                        const char* fingerprint, DWORD) {
  return from(i->context)->certificate(fingerprint, false);
}
DWORD verifyChangedCertificate(freerdp* i, const char*, UINT16, const char*, const char*, const char*,
  const char* fingerprint, const char*, const char*, const char*, DWORD) {
  return from(i->context)->certificate(fingerprint, true);
}

bool Session::configure(NSDictionary* config) {
  if (!stringField(config, @"host") || !stringField(config, @"username") ||
      !stringField(config, @"password") || !numberField(config, @"port") ||
      !numberField(config, @"width") || !numberField(config, @"height")) return false;
  NSString* host = config[@"host"]; NSString* user = config[@"username"];
  const int port = [config[@"port"] intValue];
  width = [config[@"width"] intValue]; height = [config[@"height"] intValue];
  if (!host.length || host.length > 253 || !user.length || user.length > 256 ||
      [config[@"password"] length] > 16384 || port < 1 || port > 65535 || width < 200 || height < 200 ||
      width > 8192 || height > 8192 || [host rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound)
    return false;
  const auto target = fitDisplay(width, height, displayScale(config));
  width = std::max(200, target.width);
  height = std::max(200, target.height);
  initialScale = target.desktopScale;
  automatic = ![config[@"network"] isEqual:@"tcp"];
  visible = numberField(config, @"visible") && [config[@"visible"] boolValue];
  focused = numberField(config, @"focused") && [config[@"focused"] boolValue];
  auto* created = freerdp_new();
  if (!created) return false;
  created->ContextSize = sizeof(Context);
  if (!freerdp_context_new(created)) { freerdp_free(created); return false; }
  { std::lock_guard<std::mutex> lock(instanceMutex); instance = created; }
  reinterpret_cast<Context*>(instance->context)->session = this;
  instance->PreConnect = preConnect; instance->PostConnect = postConnect;
  instance->LoadChannels = [](freerdp* value) -> BOOL { auto* c = value->context;
    if (!freerdp_client_load_addins(c->channels, c->settings) ||
        freerdp_channels_client_load_ex(c->channels, c->settings, FileChannel::entry, &from(c)->files) != 0) return FALSE;
    // Public key exchange is optional and independent of the file plugin.
    (void)freerdp_channels_client_load_ex(c->channels, c->settings, PublicKeyChannel::entry, &from(c)->publicKeys);
    (void)freerdp_channels_client_load_ex(c->channels, c->settings, LoginChannel::entry, &from(c)->login);
    return TRUE; };
  instance->PostDisconnect = postDisconnect;
  instance->VerifyCertificateEx = verifyCertificate; instance->VerifyChangedCertificateEx = verifyChangedCertificate;
  instance->AuthenticateEx = [](freerdp*, char**, char**, char**, rdp_auth_reason) -> BOOL { return FALSE; };
  auto* settings = instance->context->settings;
  char directory[] = "/tmp/termdesk-rdp-XXXXXX";
  if (!mkdtemp(directory)) return false;
  runtimeDirectory = directory;
  auto str = [&](auto key, NSString* value) { return freerdp_settings_set_string(settings, key, value.UTF8String); };
  auto b = [&](auto key, bool value) { return freerdp_settings_set_bool(settings, key, value); };
  auto u = [&](auto key, uint32_t value) { return freerdp_settings_set_uint32(settings, key, value); };
  const bool configured = str(FreeRDP_ServerHostname, host) && str(FreeRDP_Username, user) &&
    str(FreeRDP_Password, config[@"password"]) && str(FreeRDP_Domain, stringField(config,@"domain") ? config[@"domain"] : @"") &&
    str(FreeRDP_ConfigPath, [NSString stringWithUTF8String:runtimeDirectory.c_str()]) &&
    u(FreeRDP_ServerPort, port) && u(FreeRDP_DesktopWidth, width) && u(FreeRDP_DesktopHeight, height) &&
    u(FreeRDP_DesktopScaleFactor, initialScale) && u(FreeRDP_DeviceScaleFactor, target.deviceScale()) &&
    u(FreeRDP_ColorDepth, 32) && u(FreeRDP_TcpConnectTimeout, 10000) && u(FreeRDP_AuthenticationLevel, 2) &&
    b(FreeRDP_IgnoreCertificate, false) && b(FreeRDP_AutoAcceptCertificate, false) && b(FreeRDP_AutoDenyCertificate, false) &&
    b(FreeRDP_CertificateCallbackPreferPEM, false) && b(FreeRDP_NlaSecurity, true) && b(FreeRDP_TlsSecurity, true) &&
    b(FreeRDP_RdpSecurity, false) && b(FreeRDP_Authentication, true) &&
    b(FreeRDP_SupportDisplayControl, true) && b(FreeRDP_SoftwareGdi, true) && b(FreeRDP_SupportGraphicsPipeline, true) &&
    b(FreeRDP_GfxH264, true) && b(FreeRDP_GfxAVC444, true) && b(FreeRDP_GfxAVC444v2, true) &&
    // Windows sends continuous RTT probes on TCP as well as on multitransport sessions.
    b(FreeRDP_NetworkAutoDetect, true) && b(FreeRDP_SupportMultitransport, automatic) &&
    b(FreeRDP_SupportMultitransportUdp, automatic) &&
    u(FreeRDP_MultitransportFlags, automatic ? (TRANSPORT_TYPE_UDP_FECR | SOFTSYNC_TCP_TO_UDP) : 0) &&
    b(FreeRDP_RedirectClipboard, true) && b(FreeRDP_RedirectDrives, false) &&
    b(FreeRDP_RedirectHomeDrive, false) && b(FreeRDP_RedirectSerialPorts, false) &&
    b(FreeRDP_RedirectParallelPorts, false) &&
    // Negotiate RDPDR without attaching a reader. Only the local toolbar can attach it.
    b(FreeRDP_DeviceRedirection, true) && b(FreeRDP_SynchronousStaticChannels, false) &&
    b(FreeRDP_RedirectPrinters, false) && b(FreeRDP_RedirectSmartCards, false) &&
    b(FreeRDP_AudioPlayback, false) && b(FreeRDP_AudioCapture, false) && b(FreeRDP_AutoReconnectionEnabled, false);
  return configured && !stopping;
}

bool Session::connect() {
  state(@"connecting");
  const BOOL success = freerdp_connect(instance);
  auto* settings = instance->context->settings;
  char* password = freerdp_settings_get_string_writable(settings, FreeRDP_Password);
  if (password) SecureZeroMemory(password, strlen(password));
  const BOOL cleared = freerdp_settings_set_string(settings, FreeRDP_Password, nullptr);
  // FreeRDP also clones settings before login for reconnect. Replace that copy.
  if (success && (!cleared || !freerdp_persist_credentials(instance->context))) return false;
  if (!success) {
    if (!stopping) {
      const auto code = freerdp_get_last_error(instance->context);
      error(certificateRejected ? @"certificate-required" : @"connection-failed",
            certificateRejected ? @"Certificate was not approved." : @"RDP connection or authentication failed.");
      emit(@{@"type": @"diagnostic", @"code": @(code)});
    }
    return false;
  }
  connected = true; syncClipboard(); state(@"connected"); reportTransport(automatic);
  HANDLE handles[MAXIMUM_WAIT_OBJECTS] = {};
  while (!stopping && !freerdp_shall_disconnect_context(instance->context)) {
    @autoreleasepool {
      drain(); updateDisplay(); clipboard.tick(); flushFrame(); reportTransport(automatic);
      const DWORD count = freerdp_get_event_handles(instance->context, handles, MAXIMUM_WAIT_OBJECTS);
      if (!count || WaitForMultipleObjects(count, handles, FALSE, 15) == WAIT_FAILED ||
          !freerdp_check_event_handles(instance->context)) break;
    }
  }
  releaseInput(); connected = false; clipboard.setLocked(true); clipboard.setEnabled(false);
  return true;
}

void Session::run() {
  @autoreleasepool {
    if (synthetic) { runSynthetic(); return; }
    std::string line;
    { std::unique_lock<std::mutex> lock(queueMutex);
      queued.wait(lock, [&] { return stopping || !commands.empty(); });
      if (stopping) { state(@"closed"); return; }
      line = std::move(commands.front()); commands.pop_front(); }
    bool configured = false;
    @autoreleasepool {
      NSData* data = [NSData dataWithBytesNoCopy:line.data() length:line.size() freeWhenDone:NO];
      NSDictionary* config = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
      configured = [config[@"type"] isEqual:@"connect"] && configure(config);
    }
    SecureZeroMemory(line.data(), line.size()); line.clear();
    const bool didConnect = configured && connect();
    if (!didConnect && !stopping && !instance) error(@"invalid-connect", @"Invalid connection parameters.");
    { std::lock_guard<std::mutex> lock(instanceMutex);
      if (instance) {
        if (instance->context) { (void)freerdp_disconnect(instance); clipboard.detach(); freerdp_context_free(instance); }
        freerdp_free(instance); instance = nullptr;
      }
    }
    if (!runtimeDirectory.empty())
      [[NSFileManager defaultManager] removeItemAtPath:[NSString stringWithUTF8String:runtimeDirectory.c_str()] error:nil];
    state(didConnect || stopping ? @"closed" : @"error");
    // Main closes stdin or explicitly disconnects; keep the reader alive to avoid
    // destroying its Session while it may still be receiving a certificate reply.
  }
}
} // namespace

int main(int argc, char** argv) {
  @autoreleasepool {
    signal(SIGPIPE, SIG_IGN);
    // Reserve stdout exclusively for the framed protocol. Third-party printf /
    // WLog output, including client addins, is redirected to stderr.
    protocolFd = dup(STDOUT_FILENO);
    if (protocolFd < 0 || dup2(STDERR_FILENO, STDOUT_FILENO) < 0) return 2;
    if (fcntl(protocolFd, F_SETFL, fcntl(protocolFd, F_GETFL) | O_NONBLOCK) < 0) return 2;
    WLog_SetLogLevel(WLog_GetRoot(), WLOG_ERROR);
    if (freerdp_register_addin_provider(freerdp_channels_load_static_addin_entry, 0) != CHANNEL_RC_OK) return 3;
    Session s; s.synthetic = argc == 2 && !strcmp(argv[1], "--self-test");
    emit(@{@"type": @"ready", @"backend": @"freerdp", @"version": @"3.33.1", @"rendering": @"frames",
           @"rendererKind": @"software-gdi-canvas", @"synthetic": @(s.synthetic), @"smartcardHotplug": @(!s.synthetic),
           @"capabilities": @{@"directUdp": @YES, @"h264VideoToolbox": @YES,
             @"dynamicResize": @YES, @"clipboard": @YES, @"clipboardFiles": @YES, @"unicodeInput": @YES, @"audio": @NO, @"driveRedirection": @NO}});
    std::thread worker([&] { s.run(); });
    std::string line;
    while (!stopping) {
      const int ch = getchar();
      if (ch == EOF) break;
      if (ch != '\n') {
        if (line.size() >= kMaxLine) { error(@"invalid-message", @"Message limit exceeded."); break; }
        line.push_back(char(ch)); continue;
      }
      @autoreleasepool {
        NSData* data = [NSData dataWithBytes:line.data() length:line.size()];
        id value = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if (![value isKindOfClass:NSDictionary.class] || !stringField(value, @"type"))
          error(@"invalid-message", @"Expected a JSON command.");
        else s.submit(value, line);
        SecureZeroMemory(line.data(), line.size()); line.clear();
      }
    }
    s.abort(); worker.join(); close(protocolFd); return 0;
  }
}
