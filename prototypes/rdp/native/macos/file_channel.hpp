// One instance per helper process. FreeRDP owns the channel callbacks and
// keeps each write buffer until WRITE_COMPLETE or WRITE_CANCELLED.
#include <freerdp/svc.h>
#include <freerdp/channels/channels.h>

struct FileChannel {
  CHANNEL_ENTRY_POINTS_EX api{};
  void* init = nullptr;
  DWORD handle = 0;
  std::vector<BYTE> incoming;
  char name[8] = "TDFILES";

  static void opened(void* user, DWORD, UINT event, void* data, UINT32 size, UINT32 total, UINT32 flags) {
    auto& self = *static_cast<FileChannel*>(user);
    if (event == CHANNEL_EVENT_WRITE_COMPLETE || event == CHANNEL_EVENT_WRITE_CANCELLED) {
      free(data); return;
    }
    if (event != CHANNEL_EVENT_DATA_RECEIVED || total > 64000 || !data) return;
    auto& bytes = self.incoming;
    if (flags & CHANNEL_FLAG_FIRST) bytes.clear();
    if (bytes.size() + size > total) { bytes.clear(); return; }
    const auto* start = static_cast<const BYTE*>(data);
    bytes.insert(bytes.end(), start, start + size);
    if ((flags & CHANNEL_FLAG_LAST) && bytes.size() == total && total % 2 == 0) {
      @autoreleasepool {
        NSString* packet = [[NSString alloc] initWithBytes:bytes.data() length:total encoding:NSUTF16LittleEndianStringEncoding];
        if (packet) emit(@{@"type":@"file-channel", @"packet":packet});
      }
      bytes.clear();
    }
  }
  static void lifecycle(void* user, void* init, UINT event, void*, UINT) {
    auto& self = *static_cast<FileChannel*>(user);
    if (event == CHANNEL_EVENT_CONNECTED) {
      if (self.api.pVirtualChannelOpenEx(init, &self.handle, self.name, opened) != CHANNEL_RC_OK) self.handle = 0;
    } else if (event == CHANNEL_EVENT_DISCONNECTED && self.handle) {
      (void)self.api.pVirtualChannelCloseEx(init, self.handle); self.handle = 0;
    }
  }
  static BOOL entry(PCHANNEL_ENTRY_POINTS_EX api, void* init) {
    auto& self = *static_cast<FileChannel*>(reinterpret_cast<PCHANNEL_ENTRY_POINTS_FREERDP_EX>(api)->pExtendedData);
    self.api = *api; self.init = init;
    CHANNEL_DEF def{}; memcpy(def.name, self.name, sizeof(def.name)); def.options = CHANNEL_OPTION_INITIALIZED;
    return api->pVirtualChannelInitEx(&self, nullptr, init, &def, 1, VIRTUAL_CHANNEL_VERSION_WIN2000, lifecycle) == CHANNEL_RC_OK;
  }
  void sendPacket(NSString* packet) {
    if (!handle || !packet.length || packet.length > 30000) return;
    NSData* bytes = [[packet stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF16LittleEndianStringEncoding];
    void* copy = malloc(bytes.length);
    if (!copy) return;
    memcpy(copy, bytes.bytes, bytes.length);
    if (api.pVirtualChannelWriteEx(init, handle, copy, UINT32(bytes.length), copy) != CHANNEL_RC_OK) free(copy);
  }
};
