#import <AppKit/AppKit.h>
#include <node_api.h>
#include <atomic>
#include <cstdint>
#include <cstring>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

// This bridge only transports native drag promises. SSH and filesystem work stay
// in the main-process FileService, and no local or remote path enters the page.
namespace {
struct DragState;
struct AddonState;
using Completion = void (^)(NSError*);
static void Trace(const char* stage) {
  const char* enabled = std::getenv("TERMDESK_NATIVE_DRAG_TRACE");
  if (enabled && std::strcmp(enabled, "1") == 0) {
    std::fprintf(stderr, "[termdesk-native-drag] %s\n", stage);
    std::fflush(stderr);
  }
}
struct PromisedItem {
  std::string id;
  std::string name;
  bool directory = false;
  bool requested = false;
  bool finished = false;
  Completion __strong completion = nil;
};
struct NativeEvent {
  std::string type;
  std::string token;
  std::string itemId;
  std::string destination;
  bool cancelled = false;
};
struct DragState : std::enable_shared_from_this<DragState> {
  std::weak_ptr<AddonState> owner;
  std::string token;
  std::vector<PromisedItem> items;
  napi_threadsafe_function callback = nullptr;
  std::atomic<bool> closed{false};
  bool ended = false;
  bool wrote = false;
  id __strong source = nil;
  NSArray<NSFilePromiseProvider*>* __strong providers = nil;
  NSDraggingSession* __strong session = nil;
  id __strong windowObserver = nil;
};
struct AddonState {
  bool closing = false;
  std::unordered_map<std::string, std::shared_ptr<DragState>> drags;
  // A cancelled promise can still have an OS drag gesture in flight. Retain its
  // source until AppKit reports the gesture's end, and reject replacement drags.
  std::shared_ptr<DragState> active;
};
static NSString* String(const std::string& value) {
  return [[NSString alloc] initWithBytes:value.data()
                                length:value.size()
                              encoding:NSUTF8StringEncoding];
}
static NSError* Failure(NSString* detail) {
  return [NSError errorWithDomain:@"TermDesk.NativeDrag"
                            code:NSUserCancelledError
                        userInfo:@{NSLocalizedDescriptionKey:detail ?: @"File transfer cancelled"}];
}
static void Close(std::shared_ptr<DragState> state, NSString* error);
static bool Emit(const std::shared_ptr<DragState>& state, NativeEvent* event) {
  Trace(event->type == "write" ? "queue-write" : "queue-end");
  if (state->closed || !state->callback ||
      napi_call_threadsafe_function(state->callback, event, napi_tsfn_nonblocking) != napi_ok) {
    delete event;
    return false;
  }
  return true;
}
static void FinishIfConsumed(std::shared_ptr<DragState> state) {
  if (!state->ended) return;
  for (const auto& item : state->items) if (!item.finished) return;
  Close(state, @"File transfer completed");
}
static void ReleaseNative(const std::shared_ptr<DragState>& state) {
  if (state->windowObserver) {
    [[NSNotificationCenter defaultCenter] removeObserver:state->windowObserver];
    state->windowObserver = nil;
  }
  state->providers = nil;
  state->source = nil;
  state->session = nil;
}
static void Close(std::shared_ptr<DragState> state, NSString* error) {
  Trace("close");
  if (state->closed.exchange(true)) return;
  for (auto& item : state->items) {
    Completion completion = item.completion;
    item.completion = nil;
    item.finished = true;
    if (completion) completion(Failure(error));
  }
  if (state->ended) ReleaseNative(state);
  if (auto owner = state->owner.lock()) owner->drags.erase(state->token);
  if (state->callback) {
    auto callback = state->callback;
    state->callback = nullptr;
    napi_release_threadsafe_function(callback, napi_tsfn_release);
  }
}
static void CallJs(napi_env env, napi_value callback, void* context, void* data) {
  std::unique_ptr<NativeEvent> event(static_cast<NativeEvent*>(data));
  Trace(event->type == "write" ? "dispatch-write" : "dispatch-end");
  if (!env || !callback) return;
  auto* state = static_cast<DragState*>(context);
  if (state->closed && event->type != "end") return;
  napi_value object, type, token, undefined, result;
  napi_create_object(env, &object);
  napi_create_string_utf8(env, event->type.c_str(), event->type.size(), &type);
  napi_create_string_utf8(env, event->token.c_str(), event->token.size(), &token);
  napi_set_named_property(env, object, "type", type);
  napi_set_named_property(env, object, "token", token);
  if (event->type == "write") {
    napi_value itemId, destination;
    napi_create_string_utf8(env, event->itemId.c_str(), event->itemId.size(), &itemId);
    napi_create_string_utf8(env, event->destination.c_str(), event->destination.size(), &destination);
    napi_set_named_property(env, object, "itemId", itemId);
    napi_set_named_property(env, object, "destination", destination);
  } else {
    napi_value cancelled;
    napi_get_boolean(env, event->cancelled, &cancelled);
    napi_set_named_property(env, object, "cancelled", cancelled);
  }
  napi_get_undefined(env, &undefined);
  if (napi_call_function(env, undefined, callback, 1, &object, &result) != napi_ok) {
    bool pending = false;
    napi_is_exception_pending(env, &pending);
    if (pending) { napi_value ignored; napi_get_and_clear_last_exception(env, &ignored); }
    Close(state->shared_from_this(), @"The file transfer callback failed");
  }
}
static void FinalizeCallback(napi_env, void* data, void*) {
  delete static_cast<std::shared_ptr<DragState>*>(data);
}
// Chromium's native custom-data flavor contains a Pickle: payload size, map
// length, then 4-byte-aligned UTF-16LE key/value strings. This preserves the same
// verified token used by the existing renderer-to-renderer transfer flow.
static void U32(NSMutableData* data, uint32_t value) {
  uint32_t little = CFSwapInt32HostToLittle(value);
  [data appendBytes:&little length:sizeof(little)];
}
static void PickleString(NSMutableData* data, NSString* value) {
  NSData* bytes = [value dataUsingEncoding:NSUTF16LittleEndianStringEncoding];
  U32(data, static_cast<uint32_t>(value.length));
  [data appendData:bytes];
  const uint32_t zero = 0;
  NSUInteger padding = (4 - (bytes.length % 4)) % 4;
  if (padding) [data appendBytes:&zero length:padding];
}
static NSData* CustomData(NSString* token) {
  NSMutableData* payload = [NSMutableData data];
  U32(payload, 1);
  PickleString(payload, @"application/x-termdesk-files");
  PickleString(payload, token);
  NSMutableData* result = [NSMutableData data];
  U32(result, static_cast<uint32_t>(payload.length));
  [result appendData:payload];
  return result;
}
}

@interface TermDeskPromiseProvider : NSFilePromiseProvider
@property(nonatomic, copy) NSString* dragToken;
@end
@implementation TermDeskPromiseProvider
- (NSArray<NSPasteboardType>*)writableTypesForPasteboard:(NSPasteboard*)pasteboard {
  NSMutableArray* types = [[super writableTypesForPasteboard:pasteboard] mutableCopy];
  [types addObject:@"org.chromium.web-custom-data"];
  [types addObject:NSPasteboardTypeString];
  return types;
}
- (id)pasteboardPropertyListForType:(NSPasteboardType)type {
  if ([type isEqualToString:@"org.chromium.web-custom-data"]) return CustomData(self.dragToken);
  if ([type isEqualToString:NSPasteboardTypeString]) return [@"termdesk-drag:" stringByAppendingString:self.dragToken];
  return [super pasteboardPropertyListForType:type];
}
@end

@interface TermDeskDragSource : NSObject <NSFilePromiseProviderDelegate, NSDraggingSource> {
 @public std::weak_ptr<DragState> state;
}
@property(nonatomic, strong) NSOperationQueue* workQueue;
@end
@implementation TermDeskDragSource
- (void)draggingSession:(NSDraggingSession*)session willBeginAtPoint:(NSPoint)point { Trace("will-begin"); }
- (NSOperationQueue*)operationQueueForFilePromiseProvider:(NSFilePromiseProvider*)provider {
  return self.workQueue;
}
- (NSString*)filePromiseProvider:(NSFilePromiseProvider*)provider fileNameForType:(NSString*)type {
  auto current = state.lock();
  if (!current) return @"Unavailable";
  NSString* itemId = provider.userInfo;
  for (const auto& item : current->items) if ([itemId isEqualToString:String(item.id)]) return String(item.name);
  return @"Unavailable";
}
- (void)filePromiseProvider:(NSFilePromiseProvider*)provider
         writePromiseToURL:(NSURL*)url
         completionHandler:(void (^)(NSError* errorOrNil))handler {
  Trace("promise-write");
  auto current = state.lock();
  if (!current || current->closed || !url.isFileURL) { handler(Failure(@"File transfer cancelled")); return; }
  NSString* itemId = provider.userInfo;
  Completion copiedHandler = [handler copy];
  // Delegate calls can arrive on the promise operation queue. All shared state
  // and all JavaScript interaction remain on Electron's main thread.
  dispatch_async(dispatch_get_main_queue(), ^{
    if (current->closed) { copiedHandler(Failure(@"File transfer cancelled")); return; }
    for (auto& item : current->items) {
      if (![itemId isEqualToString:String(item.id)]) continue;
      if (item.requested) { copiedHandler(Failure(@"This file promise has already been consumed")); return; }
      const char* destination = url.path.UTF8String;
      if (!destination || !url.path.isAbsolutePath) { copiedHandler(Failure(@"Invalid drop destination")); return; }
      item.requested = true;
      current->wrote = true;
      item.completion = copiedHandler;
      if (!Emit(current, new NativeEvent{"write", current->token, item.id, destination, false})) Close(current, @"File transfer is unavailable");
      return;
    }
    copiedHandler(Failure(@"File promise is no longer available"));
  });
}
- (NSDragOperation)draggingSession:(NSDraggingSession*)session
 sourceOperationMaskForDraggingContext:(NSDraggingContext)context { return NSDragOperationCopy; }
- (BOOL)ignoreModifierKeysForDraggingSession:(NSDraggingSession*)session { return YES; }
- (void)draggingSession:(NSDraggingSession*)session endedAtPoint:(NSPoint)point operation:(NSDragOperation)operation {
  auto current = state.lock();
  if (!current) return;
  current->ended = true;
  if (auto owner = current->owner.lock()) if (owner->active == current) owner->active.reset();
  if (current->closed) { ReleaseNative(current); return; }
  const bool cancelled = operation == NSDragOperationNone;
  Trace(cancelled ? "end-cancelled" : "end-copy");
  Emit(current, new NativeEvent{"end", current->token, {}, {}, cancelled});
  if (cancelled) { Close(current, @"Drag cancelled"); return; }
  FinishIfConsumed(current);
  // Finder may ask for promises after the drag-end notification. Keep them
  // alive; only discard completely unconsumed drags after a generous grace.
  std::weak_ptr<DragState> weak = current;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 60LL * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
    auto stale = weak.lock();
    if (stale && !stale->closed && stale->ended && !stale->wrote) Close(stale, @"No application consumed this drag");
  });
}
@end

namespace {
static bool ReadString(napi_env env, napi_value value, std::string* output, size_t limit = 4096) {
  napi_valuetype type;
  size_t length = 0;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string ||
      napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok || !length || length > limit) return false;
  std::vector<char> bytes(length + 1);
  if (napi_get_value_string_utf8(env, value, bytes.data(), bytes.size(), &length) != napi_ok) return false;
  output->assign(bytes.data(), length);
  for (unsigned char character : *output) if (character < 32 || character == 127) return false;
  return true;
}
static napi_value Throw(napi_env env, const char* message) { napi_throw_error(env, nullptr, message); return nullptr; }
static napi_value Undefined(napi_env env) { napi_value value; napi_get_undefined(env, &value); return value; }
static std::shared_ptr<AddonState> Owner(napi_env env) {
  void* pointer = nullptr;
  napi_get_instance_data(env, &pointer);
  return pointer ? *static_cast<std::shared_ptr<AddonState>*>(pointer) : nullptr;
}
static NSView* FindView(NSView* root, uintptr_t address) {
  if (reinterpret_cast<uintptr_t>((__bridge void*)root) == address) return root;
  for (NSView* child in root.subviews) if (NSView* found = FindView(child, address)) return found;
  return nil;
}
static napi_value StartDrag(napi_env env, napi_callback_info info) {
  if (![NSThread isMainThread]) return Throw(env, "Native dragging must start on the main thread");
  auto owner = Owner(env);
  if (!owner || owner->closing) return Throw(env, "Native dragging is shutting down");
  if (owner->active && !owner->active->ended) return Throw(env, "Another native drag is still in progress");
  size_t count = 4;
  napi_value args[4];
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  if (count != 4) return Throw(env, "Expected window handle, items, token and callback");
  bool buffer = false, array = false;
  void* bytes = nullptr;
  size_t size = 0;
  napi_is_buffer(env, args[0], &buffer);
  if (!buffer || napi_get_buffer_info(env, args[0], &bytes, &size) != napi_ok || size != sizeof(uintptr_t)) return Throw(env, "Invalid native window handle");
  uintptr_t address = 0;
  std::memcpy(&address, bytes, sizeof(address));
  if (!address) return Throw(env, "Invalid native window handle");
  // Never message an arbitrary caller-supplied pointer. Match it against views
  // owned by an actual NSApp window before using the handle.
  NSView* view = nil;
  for (NSWindow* window in NSApp.windows) if ((view = FindView(window.contentView, address))) break;
  if (!view || !view.window || !view.window.isVisible) return Throw(env, "Native drag window is unavailable");
  napi_valuetype callbackType;
  napi_typeof(env, args[3], &callbackType);
  std::string token;
  if (!ReadString(env, args[2], &token, 256) || callbackType != napi_function) return Throw(env, "Invalid native drag token or callback");
  if (owner->drags.count(token) || owner->drags.size() >= 16) return Throw(env, "Too many active native drags");
  uint32_t length = 0;
  napi_is_array(env, args[1], &array);
  if (!array || napi_get_array_length(env, args[1], &length) != napi_ok || !length || length > 200) return Throw(env, "Drag between 1 and 200 files or directories");
  auto current = std::make_shared<DragState>();
  current->owner = owner;
  current->token = token;
  std::unordered_set<std::string> ids;
  for (uint32_t index = 0; index < length; ++index) {
    napi_value value, id, name, directory;
    napi_valuetype directoryType;
    PromisedItem item;
    if (napi_get_element(env, args[1], index, &value) != napi_ok ||
        napi_get_named_property(env, value, "id", &id) != napi_ok ||
        napi_get_named_property(env, value, "name", &name) != napi_ok ||
        napi_get_named_property(env, value, "directory", &directory) != napi_ok ||
        !ReadString(env, id, &item.id, 256) || !ReadString(env, name, &item.name, 1024) ||
        item.name == "." || item.name == ".." || item.name.find_first_of("/\\") != std::string::npos ||
        !ids.insert(item.id).second || napi_typeof(env, directory, &directoryType) != napi_ok ||
        directoryType != napi_boolean || napi_get_value_bool(env, directory, &item.directory) != napi_ok) return Throw(env, "Invalid promised file or directory");
    for (const auto& [otherToken, drag] : owner->drags) for (const auto& other : drag->items)
      if (other.id == item.id) return Throw(env, "Duplicate promised file identifier");
    current->items.push_back(std::move(item));
  }
  napi_value resource;
  napi_create_string_utf8(env, "TermDeskFinderDrag", NAPI_AUTO_LENGTH, &resource);
  auto* retained = new std::shared_ptr<DragState>(current);
  if (napi_create_threadsafe_function(env, args[3], nullptr, resource, 0, 1, retained, FinalizeCallback,
                                     current.get(), CallJs, &current->callback) != napi_ok) {
    delete retained;
    return Throw(env, "Cannot create native drag callback");
  }
  // AppKit may be the only active event source (no Node socket/timer). Keep
  // this async handle referenced so Electron pumps queued TSFN callbacks.
  // Close releases it after cancellation or promise completion.
  TermDeskDragSource* source = [[TermDeskDragSource alloc] init];
  source->state = current;
  source.workQueue = [[NSOperationQueue alloc] init];
  source.workQueue.name = @"TermDesk Finder file promises";
  source.workQueue.maxConcurrentOperationCount = 2;
  NSMutableArray<NSFilePromiseProvider*>* providers = [NSMutableArray array];
  NSMutableArray<NSDraggingItem*>* draggingItems = [NSMutableArray array];
  NSPoint windowPoint = view.window.mouseLocationOutsideOfEventStream;
  NSPoint point = [view convertPoint:windowPoint fromView:nil];
  for (const auto& item : current->items) {
    TermDeskPromiseProvider* provider = [[TermDeskPromiseProvider alloc] initWithFileType:item.directory ? @"public.folder" : @"public.data" delegate:source];
    provider.userInfo = String(item.id);
    provider.dragToken = String(token);
    [providers addObject:provider];
    NSDraggingItem* draggingItem = [[NSDraggingItem alloc] initWithPasteboardWriter:provider];
    NSImage* image = [[NSImage imageNamed:item.directory ? NSImageNameFolder : NSImageNameMultipleDocuments] copy];
    if (!image) image = [[NSImage alloc] initWithSize:NSMakeSize(32, 32)];
    image.size = NSMakeSize(32, 32);
    [draggingItem setDraggingFrame:NSMakeRect(point.x - 16, point.y - 16, 32, 32) contents:image];
    [draggingItems addObject:draggingItem];
  }
  current->source = source;
  current->providers = providers;
  owner->drags.emplace(token, current);
  std::weak_ptr<DragState> weak = current;
  current->windowObserver = [[NSNotificationCenter defaultCenter] addObserverForName:NSWindowWillCloseNotification object:view.window queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification*) {
    if (auto closing = weak.lock()) {
      closing->ended = true;
      Close(closing, @"Window closed");
      ReleaseNative(closing);
      if (auto owner = closing->owner.lock()) if (owner->active == closing) owner->active.reset();
    }
  }];
  NSTimeInterval timestamp = NSApp.currentEvent ? NSApp.currentEvent.timestamp : NSProcessInfo.processInfo.systemUptime;
  NSEvent* event = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDragged location:windowPoint modifierFlags:0 timestamp:timestamp windowNumber:view.window.windowNumber context:nil eventNumber:0 clickCount:1 pressure:1.0];
  @try {
    owner->active = current;
    current->session = [view beginDraggingSessionWithItems:draggingItems event:event source:source];
    current->session.animatesToStartingPositionsOnCancelOrFail = YES;
    current->session.draggingFormation = NSDraggingFormationPile;
  } @catch (NSException* exception) {
    current->ended = true; owner->active.reset();
    Close(current, @"Cannot start native dragging");
    return Throw(env, "Cannot start native dragging");
  }
  Trace("session-created");
  if (current->closed) { ReleaseNative(current); return Undefined(env); }
  if (!current->session) { current->ended = true; owner->active.reset(); Close(current, @"Cannot start native dragging"); return Throw(env, "Cannot start native dragging"); }
  return Undefined(env);
}
static napi_value Complete(napi_env env, napi_callback_info info) {
  if (![NSThread isMainThread]) return Throw(env, "File promises must complete on the main thread");
  size_t count = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
  std::string itemId, error;
  if (!count || !ReadString(env, args[0], &itemId, 256)) return Throw(env, "Invalid promised file identifier");
  if (count > 1) {
    napi_valuetype type;
    napi_typeof(env, args[1], &type);
    if (type != napi_undefined && type != napi_null && !ReadString(env, args[1], &error)) return Throw(env, "Invalid file transfer error");
  }
  auto owner = Owner(env);
  if (!owner || owner->closing) return Undefined(env);
  for (const auto& [token, current] : owner->drags) {
    for (auto& item : current->items) {
      if (item.id != itemId || !item.requested || item.finished) continue;
      Completion handler = item.completion;
      item.completion = nil;
      item.finished = true;
      if (handler) handler(error.empty() ? nil : Failure(String(error)));
      FinishIfConsumed(current);
      return Undefined(env);
    }
  }
  return Undefined(env);
}
static napi_value Cancel(napi_env env, napi_callback_info info) {
  if (![NSThread isMainThread]) return Throw(env, "Native dragging must cancel on the main thread");
  size_t count = 1;
  napi_value value;
  napi_get_cb_info(env, info, &count, &value, nullptr, nullptr);
  std::string token;
  if (!count || !ReadString(env, value, &token, 256)) return Throw(env, "Invalid native drag token");
  auto owner = Owner(env);
  if (owner) { auto found = owner->drags.find(token); if (found != owner->drags.end()) { auto current = found->second; Close(current, @"Drag cancelled"); } }
  return Undefined(env);
}
static void Shutdown(void* data) {
  auto owner = *static_cast<std::shared_ptr<AddonState>*>(data);
  if (owner->closing) return;
  owner->closing = true;
  std::vector<std::shared_ptr<DragState>> drags;
  for (const auto& [token, current] : owner->drags) drags.push_back(current);
  if (owner->active) drags.push_back(owner->active);
  for (const auto& current : drags) {
    current->ended = true;
    Close(current, @"Application closed");
    ReleaseNative(current);
  }
  owner->active.reset();
}
static void FinalizeAddon(napi_env env, void* data, void*) {
  // Either hook can run first during environment teardown. Remove the hook
  // before releasing its holder so no later callback observes freed memory.
  napi_remove_env_cleanup_hook(env, Shutdown, data);
  Shutdown(data);
  delete static_cast<std::shared_ptr<AddonState>*>(data);
}
static napi_value Initialize(napi_env env, napi_value exports) {
  auto* owner = new std::shared_ptr<AddonState>(std::make_shared<AddonState>());
  napi_set_instance_data(env, owner, FinalizeAddon, nullptr);
  napi_add_env_cleanup_hook(env, Shutdown, owner);
  napi_property_descriptor methods[] = {
    {"startDrag", nullptr, StartDrag, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"complete", nullptr, Complete, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"cancel", nullptr, Cancel, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, 3, methods);
  return exports;
}
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, Initialize)
