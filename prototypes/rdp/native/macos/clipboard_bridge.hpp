#pragma once
// A session-scoped CLIPRDR bridge. It never opens the OS pasteboard.
#include <freerdp/client/cliprdr.h>
#include <freerdp/channels/cliprdr.h>
#include <winpr/clipboard.h>
#include <functional>
#include <cmath>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <chrono>
#include <sys/stat.h>
#include <unistd.h>
#include "clipboard_files.hpp"

namespace tdclip {
inline bool validText(NSString* text, NSUInteger maximum = 4096) {
  if (![text isKindOfClass:NSString.class] || text.length > maximum) return false;
  for (NSUInteger i = 0; i < text.length; ++i) {
    const unichar c = [text characterAtIndex:i];
    if (!c) return false;
    if (c >= 0xd800 && c <= 0xdbff) {
      if (++i >= text.length) return false;
      const unichar next = [text characterAtIndex:i];
      if (next < 0xdc00 || next > 0xdfff) return false;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}

class ClipboardBridge {
 public:
  using Writer = std::function<bool(NSDictionary*)>;
  explicit ClipboardBridge(Writer writer) : writer_(std::move(writer)) {}
  ~ClipboardBridge() { detach(); }

  void attach(CliprdrClientContext* context) {
    std::lock_guard<std::recursive_mutex> guard(mutex_);
    context_ = context; context->custom = this;
    context->MonitorReady = monitorReady; context->ServerCapabilities = serverCapabilities;
    context->ServerFormatList = serverFormatList;
    context->ServerFormatListResponse = serverFormatListResponse;
    context->ServerFormatDataRequest = serverFormatDataRequest;
    context->ServerFormatDataResponse = serverFormatDataResponse;
    context->ServerFileContentsRequest = serverFileContentsRequest;
    context->ServerFileContentsResponse = serverFileContentsResponse;
    context->ServerLockClipboardData = serverLock; context->ServerUnlockClipboardData = serverUnlock;
  }
  void detach() {
    std::lock_guard<std::recursive_mutex> guard(mutex_);
    cancelDownload(@"clipboard-closed");
    if (context_) {
      context_->custom = nullptr; context_->MonitorReady = nullptr; context_->ServerCapabilities = nullptr;
      context_->ServerFormatList = nullptr; context_->ServerFormatListResponse = nullptr;
      context_->ServerFormatDataRequest = nullptr; context_->ServerFormatDataResponse = nullptr;
      context_->ServerFileContentsRequest = nullptr; context_->ServerFileContentsResponse = nullptr;
      context_->ServerLockClipboardData = nullptr; context_->ServerUnlockClipboardData = nullptr;
    }
    context_ = nullptr; ready_ = false; enabled_ = false; awaitingAck_ = false;
    copyIntent_ = false; copyGeneration_ = 0; pendingWasIntent_ = false;
    current_.reset(); next_.reset(); lockedOffers_.clear(); remote_.clear();
  }
  void setEnabled(bool enabled) {
    std::lock_guard<std::recursive_mutex> guard(mutex_);
    const bool changed = enabled_ != enabled;
    enabled_ = enabled && !locked_;
    // Returning from a local dialog does not create a new clipboard offer.
    // Re-advertising the old local offer invalidates Windows' current formats.
    if (changed && enabled_) {
      if (next_) publish();
      requestRemote();
    }
  }
  void setLocked(bool locked) {
    std::lock_guard<std::recursive_mutex> guard(mutex_);
    locked_ = locked;
    if (locked) { enabled_ = false; copyIntent_ = false; copyGeneration_ = 0; cancelDownload(@"clipboard-locked"); }
  }
  bool command(NSDictionary* value) {
    std::lock_guard<std::recursive_mutex> guard(mutex_);
    NSString* type = value[@"type"];
    if ([type isEqual:@"clipboard-copy-intent"]) {
      if (!locked_) { copyIntent_ = true; copyGeneration_ = 0; copyDeadline_ = Clock::now() + std::chrono::seconds(5); }
      return true;
    }
    if ([type isEqual:@"clipboard-cancel"]) {
      NSString* request = value[@"requestId"];
      if ([request isKindOfClass:NSString.class] && request.length && request.length <= 128 &&
          [request rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location == NSNotFound) {
        if (download_ && download_->id == request.UTF8String) cancelDownload(@"clipboard-cancelled");
        else report(@"clipboard-cancelled", request); // Idempotent acknowledgement, no future download is affected.
      }
      return true;
    }
    if ([type isEqual:@"clipboard-set"]) return setLocal(value);
    if ([type isEqual:@"clipboard-files-request"]) return startDownload(value);
    return false;
  }
  void tick() {
    std::lock_guard<std::recursive_mutex> guard(mutex_);
    const auto now = Clock::now();
    if (awaitingAck_ && !ackTimedOut_ && now > ackDeadline_) {
      ackTimedOut_ = true;
      if (current_) published(current_->generation, false);
      report(@"clipboard-publish-timeout");
    }
    if (pendingFormat_ && !readTimedOut_ && now > readDeadline_) { readTimedOut_ = true; report(@"clipboard-read-timeout"); }
    if (download_ && now > download_->deadline) cancelDownload(@"clipboard-file-timeout");
  }

 private:
  using Clock = std::chrono::steady_clock;
  struct Offer {
    bool plugin = false;
    uint64_t generation = 0;
    std::vector<uint8_t> text, wire;
    std::vector<FileEntry> files;
  };
  struct Download {
    std::string id, directory;
    uint32_t generation = 0, stream = 0, lockId = 0;
    std::vector<FileEntry> files;
    std::vector<std::string> roots;
    size_t index = 0;
    uint64_t offset = 0, total = 0, done = 0;
    uint32_t requested = 0;
    int rootFd = -1, fileFd = -1;
    Clock::time_point deadline;
    ~Download() { if (fileFd >= 0) close(fileFd); if (rootFd >= 0) close(rootFd); }
  };
  static constexpr uint32_t kFileFormat = 0xc001, kChunk = 65536;
  // Explorer chooses its own range size when reading our file offers.
  static constexpr uint32_t kMaxFileResponse = 16 * 1024 * 1024;
  static constexpr uint64_t kMaximumTransfer = uint64_t(8) * 1024 * 1024 * 1024;
  std::recursive_mutex mutex_;
  Writer writer_;
  CliprdrClientContext* context_ = nullptr;
  bool ready_ = false, enabled_ = false, locked_ = false, awaitingAck_ = false, ackTimedOut_ = false;
  uint32_t serverFlags_ = 0, remoteGeneration_ = 0, remoteText_ = 0, remoteFile_ = 0;
  uint32_t consumedGeneration_ = 0;
  uint32_t pendingFormat_ = 0, pendingGeneration_ = 0, nextStream_ = 0, nextLock_ = 0;
  Clock::time_point ackDeadline_, readDeadline_, copyDeadline_;
  bool readTimedOut_ = false, copyIntent_ = false, pendingWasIntent_ = false;
  uint32_t copyGeneration_ = 0;
  std::shared_ptr<Offer> current_, next_;
  std::map<uint32_t, std::shared_ptr<Offer>> lockedOffers_;
  std::vector<FileEntry> remote_;
  std::unique_ptr<Download> download_;

  static ClipboardBridge* self(CliprdrClientContext* c) { return static_cast<ClipboardBridge*>(c->custom); }
  void report(NSString* code, NSString* request = nil) {
    NSMutableDictionary* event = [@{@"type": @"clipboard-error", @"code": code} mutableCopy];
    if (request) event[@"requestId"] = request;
    writer_(event);
  }
  void published(uint64_t generation, bool success) {
    if (generation) writer_(@{@"type": @"clipboard-published", @"generation": @(generation), @"success": @(success)});
  }
  bool setLocal(NSDictionary* value) {
    NSArray* files = value[@"files"];
    const bool plugin = [value[@"plugin"] isEqual:@YES] && !value[@"text"] &&
      [files isKindOfClass:NSArray.class] && files.count == 1 && [files[0] isKindOfClass:NSDictionary.class] &&
      [files[0][@"name"] isEqual:@"TermDeskFiles.exe"];
    if (locked_ || (!enabled_ && !plugin) || ![value[@"generation"] isKindOfClass:NSNumber.class]) { report(@"clipboard-unavailable"); return true; }
    const double gen = [value[@"generation"] doubleValue];
    if (!std::isfinite(gen) || gen < 1 || gen > 9007199254740991.0 || std::floor(gen) != gen) { report(@"clipboard-invalid"); return true; }
    auto offer = std::make_shared<Offer>(); offer->generation = uint64_t(gen); offer->plugin = plugin;
    if (value[@"text"] && !value[@"files"]) {
      NSString* text = value[@"text"];
      if (!validText(text)) { published(offer->generation, false); report(@"clipboard-invalid"); return true; }
      offer->text.resize((text.length + 1) * 2);
      for (NSUInteger i = 0; i < text.length; ++i) {
        const unichar c = [text characterAtIndex:i]; offer->text[i * 2] = c & 0xff; offer->text[i * 2 + 1] = c >> 8;
      }
    } else if (value[@"files"] && !value[@"text"]) {
      if (!localManifest(value[@"files"], offer->files, offer->wire)) { published(offer->generation, false); report(@"clipboard-invalid-files"); return true; }
    } else { published(offer->generation, false); report(@"clipboard-invalid"); return true; }
    uint64_t total = 0;
    for (const auto& file : offer->files) {
      if (file.size > kMaximumTransfer - total) { published(offer->generation, false); report(@"clipboard-too-large"); return true; }
      total += file.size;
    }
    if (next_) published(next_->generation, false);
    next_ = offer; publish(); return true;
  }
  void publish() {
    if (!context_ || !ready_ || (!enabled_ && !(next_ && next_->plugin)) || locked_ || awaitingAck_) return;
    if (next_) { current_ = next_; next_.reset(); }
    CLIPRDR_FORMAT format{};
    CLIPRDR_FORMAT_LIST list{};
    if (current_) {
      if (!current_->files.empty()) {
        if (!(serverFlags_ & CB_STREAM_FILECLIP_ENABLED)) { published(current_->generation, false); report(@"clipboard-files-unavailable"); current_.reset(); }
        else {
          if (!(serverFlags_ & CB_HUGE_FILE_SUPPORT_ENABLED)) for (const auto& file : current_->files) if (file.size >= 0x80000000ULL) {
            published(current_->generation, false); report(@"clipboard-large-file-unavailable"); current_.reset(); break;
          }
          if (current_) { format.formatId = kFileFormat; format.formatName = const_cast<char*>("FileGroupDescriptorW"); list.numFormats = 1; list.formats = &format; }
        }
      } else { format.formatId = CF_UNICODETEXT; list.numFormats = 1; list.formats = &format; }
    }
    list.common.msgType = CB_FORMAT_LIST;
    awaitingAck_ = true; ackTimedOut_ = false; ackDeadline_ = Clock::now() + std::chrono::seconds(30);
    if (context_->ClientFormatList(context_, &list) != CHANNEL_RC_OK) {
      awaitingAck_ = false; if (current_) published(current_->generation, false); report(@"clipboard-publish-failed");
    }
  }
  void requestRemote() {
    if (!context_ || !ready_ || (!enabled_ && copyGeneration_ != remoteGeneration_) || locked_ || pendingFormat_ || !remoteGeneration_) return;
    if (consumedGeneration_ == remoteGeneration_) return;
    const uint32_t format = remoteFile_ ? remoteFile_ : remoteText_;
    if (!format) return;
    CLIPRDR_FORMAT_DATA_REQUEST request{}; request.common.msgType = CB_FORMAT_DATA_REQUEST; request.requestedFormatId = format;
    pendingFormat_ = format; pendingGeneration_ = remoteGeneration_; pendingWasIntent_ = copyGeneration_ == remoteGeneration_; readTimedOut_ = false; readDeadline_ = Clock::now() + std::chrono::seconds(30);
    if (context_->ClientFormatDataRequest(context_, &request) != CHANNEL_RC_OK) { pendingFormat_ = 0; report(@"clipboard-read-failed"); }
  }
  static UINT monitorReady(CliprdrClientContext* c, const CLIPRDR_MONITOR_READY*) {
    auto* s = self(c); if (!s) return CHANNEL_RC_OK;
    std::lock_guard<std::recursive_mutex> guard(s->mutex_);
    CLIPRDR_GENERAL_CAPABILITY_SET general{};
    general.capabilitySetType = CB_CAPSTYPE_GENERAL; general.capabilitySetLength = CB_CAPSTYPE_GENERAL_LEN;
    general.version = CB_CAPS_VERSION_2;
    general.generalFlags = CB_USE_LONG_FORMAT_NAMES | CB_STREAM_FILECLIP_ENABLED | CB_FILECLIP_NO_FILE_PATHS | CB_CAN_LOCK_CLIPDATA | CB_HUGE_FILE_SUPPORT_ENABLED;
    CLIPRDR_CAPABILITIES caps{}; caps.common.msgType = CB_CLIP_CAPS; caps.cCapabilitiesSets = 1;
    caps.capabilitySets = reinterpret_cast<CLIPRDR_CAPABILITY_SET*>(&general);
    const UINT result = c->ClientCapabilities(c, &caps);
    if (result != CHANNEL_RC_OK) return result;
    s->ready_ = true;
    // Complete channel initialization with an empty offer, without touching any
    // OS clipboard while the main process has not granted foreground ownership.
    if (!s->enabled_) {
      CLIPRDR_FORMAT_LIST empty{}; empty.common.msgType = CB_FORMAT_LIST;
      s->awaitingAck_ = true; s->ackTimedOut_ = false; s->ackDeadline_ = Clock::now() + std::chrono::seconds(30);
      const UINT announced = c->ClientFormatList(c, &empty);
      if (announced != CHANNEL_RC_OK) s->awaitingAck_ = false;
      return announced;
    }
    s->publish(); return CHANNEL_RC_OK;
  }
  static UINT serverCapabilities(CliprdrClientContext* c, const CLIPRDR_CAPABILITIES* caps) {
    auto* s = self(c); if (!s) return CHANNEL_RC_OK;
    std::lock_guard<std::recursive_mutex> guard(s->mutex_);
    s->serverFlags_ = 0;
    if (!caps || caps->cCapabilitiesSets > 32 || !caps->capabilitySets) return CHANNEL_RC_OK;
    const BYTE* p = reinterpret_cast<const BYTE*>(caps->capabilitySets);
    for (uint32_t i = 0; i < caps->cCapabilitiesSets; ++i) {
      const auto* base = reinterpret_cast<const CLIPRDR_CAPABILITY_SET*>(p);
      if (base->capabilitySetLength < sizeof(CLIPRDR_CAPABILITY_SET) || base->capabilitySetLength > 4096) return ERROR_INVALID_DATA;
      if (base->capabilitySetType == CB_CAPSTYPE_GENERAL && base->capabilitySetLength >= sizeof(CLIPRDR_GENERAL_CAPABILITY_SET))
        s->serverFlags_ = reinterpret_cast<const CLIPRDR_GENERAL_CAPABILITY_SET*>(p)->generalFlags;
      p += base->capabilitySetLength;
    }
    return CHANNEL_RC_OK;
  }
  static UINT serverFormatList(CliprdrClientContext* c, const CLIPRDR_FORMAT_LIST* list) {
    auto* s = self(c); if (!s) return CHANNEL_RC_OK;
    std::lock_guard<std::recursive_mutex> guard(s->mutex_);
    if (!list || list->numFormats > 256 || (list->numFormats && !list->formats) || s->remoteGeneration_ == UINT32_MAX) return ERROR_INVALID_DATA;
    ++s->remoteGeneration_; s->remoteText_ = 0; s->remoteFile_ = 0; s->remote_.clear();
    for (uint32_t i = 0; i < list->numFormats; ++i) {
      if (list->formats[i].formatId == CF_UNICODETEXT) s->remoteText_ = CF_UNICODETEXT;
      if (list->formats[i].formatName && !strcmp(list->formats[i].formatName, "FileGroupDescriptorW")) s->remoteFile_ = list->formats[i].formatId;
    }
    if (s->copyIntent_ && Clock::now() <= s->copyDeadline_ && !s->locked_ && (s->remoteText_ || s->remoteFile_)) {
      s->copyIntent_ = false; s->copyGeneration_ = s->remoteGeneration_;
    }
    if (s->download_ && !s->download_->lockId) s->cancelDownload(@"clipboard-stale");
    CLIPRDR_FORMAT_LIST_RESPONSE ack{}; ack.common.msgType = CB_FORMAT_LIST_RESPONSE; ack.common.msgFlags = CB_RESPONSE_OK;
    const UINT result = c->ClientFormatListResponse(c, &ack);
    if (result == CHANNEL_RC_OK) s->requestRemote();
    return result;
  }
  static UINT serverFormatListResponse(CliprdrClientContext* c, const CLIPRDR_FORMAT_LIST_RESPONSE* response) {
    auto* s = self(c); if (!s) return CHANNEL_RC_OK;
    std::lock_guard<std::recursive_mutex> guard(s->mutex_);
    if (!s->awaitingAck_) return CHANNEL_RC_OK;
    const bool success = (response->common.msgFlags & CB_RESPONSE_OK) && !s->ackTimedOut_;
    s->awaitingAck_ = false;
    if (s->current_) s->published(s->current_->generation, success);
    if (s->next_) s->publish();
    return CHANNEL_RC_OK;
  }
  static UINT serverFormatDataRequest(CliprdrClientContext* c, const CLIPRDR_FORMAT_DATA_REQUEST* request) {
    auto* s = self(c); if (!s) return CHANNEL_RC_OK;
    std::lock_guard<std::recursive_mutex> guard(s->mutex_);
    CLIPRDR_FORMAT_DATA_RESPONSE response{}; response.common.msgType = CB_FORMAT_DATA_RESPONSE; response.common.msgFlags = CB_RESPONSE_FAIL;
    if (s->current_ && !s->locked_ && (s->enabled_ || !s->current_->files.empty())) {
      const auto& data = request->requestedFormatId == CF_UNICODETEXT ? s->current_->text : request->requestedFormatId == kFileFormat ? s->current_->wire : std::vector<uint8_t>{};
      if (!data.empty()) { response.common.msgFlags = CB_RESPONSE_OK; response.common.dataLen = uint32_t(data.size()); response.requestedFormatData = data.data(); return c->ClientFormatDataResponse(c, &response); }
    }
    return c->ClientFormatDataResponse(c, &response);
  }
  static UINT serverFormatDataResponse(CliprdrClientContext* c, const CLIPRDR_FORMAT_DATA_RESPONSE* response) {
    auto* s = self(c); if (!s) return CHANNEL_RC_OK;
    std::lock_guard<std::recursive_mutex> guard(s->mutex_);
    const uint32_t format = s->pendingFormat_, generation = s->pendingGeneration_;
    const bool intent = s->pendingWasIntent_ && s->copyGeneration_ == generation;
    s->pendingFormat_ = 0; s->pendingWasIntent_ = false;
    if (intent) s->copyGeneration_ = 0;
    if (!format) return CHANNEL_RC_OK;
    if ((!s->enabled_ && !intent) || s->locked_ || generation != s->remoteGeneration_) { if (generation != s->remoteGeneration_) s->requestRemote(); return CHANNEL_RC_OK; }
    s->consumedGeneration_ = generation;
    if (!(response->common.msgFlags & CB_RESPONSE_OK) || !response->requestedFormatData) { s->report(@"clipboard-read-failed"); return CHANNEL_RC_OK; }
    const auto* data = response->requestedFormatData; const size_t length = response->common.dataLen;
    if (format == CF_UNICODETEXT) {
      if (length < 2 || length > 8194 || length % 2 || data[length - 1] || data[length - 2]) { s->report(@"clipboard-invalid-text"); return CHANNEL_RC_OK; }
      std::vector<unichar> chars(length / 2 - 1);
      for (size_t i = 0; i < chars.size(); ++i) chars[i] = uint16_t(data[i * 2]) | (uint16_t(data[i * 2 + 1]) << 8);
      NSString* text = [[NSString alloc] initWithCharacters:chars.data() length:chars.size()];
      if (validText(text)) s->writer_(@{@"type": @"clipboard-text", @"generation": @(generation), @"text": text});
      else s->report(@"clipboard-invalid-text");
    } else {
      std::vector<FileEntry> files;
      if (!remoteManifest(data, length, files)) { s->report(@"clipboard-invalid-files"); return CHANNEL_RC_OK; }
      s->remote_ = std::move(files); NSMutableArray* roots = [NSMutableArray array];
      for (size_t i = 0; i < s->remote_.size(); ++i) {
        const auto& file = s->remote_[i]; if (file.name.find('\\') != std::string::npos) continue;
        NSString* name = [NSString stringWithUTF8String:file.name.c_str()]; if (!name) return ERROR_INVALID_DATA;
        [roots addObject:@{@"index": @(i), @"name": name, @"size": @(file.size), @"directory": @(file.directory)}];
      }
      s->writer_(@{@"type": @"clipboard-files", @"generation": @(generation), @"files": roots});
    }
    return CHANNEL_RC_OK;
  }
  static UINT serverLock(CliprdrClientContext* c, const CLIPRDR_LOCK_CLIPBOARD_DATA* request) {
    auto* s = self(c); if (!s) return CHANNEL_RC_OK;
    std::lock_guard<std::recursive_mutex> guard(s->mutex_);
    if (s->lockedOffers_.size() < 16 && s->current_ && !s->locked_) s->lockedOffers_[request->clipDataId] = s->current_;
    return CHANNEL_RC_OK;
  }
  static UINT serverUnlock(CliprdrClientContext* c, const CLIPRDR_UNLOCK_CLIPBOARD_DATA* request) {
    auto* s = self(c); if (!s) return CHANNEL_RC_OK;
    std::lock_guard<std::recursive_mutex> guard(s->mutex_); s->lockedOffers_.erase(request->clipDataId); return CHANNEL_RC_OK;
  }
  static UINT serverFileContentsRequest(CliprdrClientContext* c, const CLIPRDR_FILE_CONTENTS_REQUEST* request) {
    auto* s = self(c); if (!s) return CHANNEL_RC_OK;
    std::lock_guard<std::recursive_mutex> guard(s->mutex_);
    CLIPRDR_FILE_CONTENTS_RESPONSE response{}; response.common.msgType = CB_FILECONTENTS_RESPONSE;
    response.common.msgFlags = CB_RESPONSE_FAIL; response.streamId = request->streamId;
    auto offer = s->current_;
    if (request->haveClipDataId) { const auto found = s->lockedOffers_.find(request->clipDataId); offer = found == s->lockedOffers_.end() ? nullptr : found->second; }
    if (!offer || s->locked_ || request->listIndex >= offer->files.size()) return c->ClientFileContentsResponse(c, &response);
    const auto& file = offer->files[request->listIndex];
    if (file.directory) return c->ClientFileContentsResponse(c, &response);
    const int fd = openSource(file);
    if (fd < 0) return c->ClientFileContentsResponse(c, &response);
    std::vector<uint8_t> bytes;
    if (request->dwFlags == FILECONTENTS_SIZE && request->cbRequested == 8) {
      bytes.resize(8); for (int i = 0; i < 8; ++i) bytes[i] = uint8_t(file.size >> (i * 8));
      response.common.msgFlags = CB_RESPONSE_OK;
    } else if (request->dwFlags == FILECONTENTS_RANGE && request->cbRequested > 0) {
      const uint64_t offset = uint64_t(request->nPositionLow) | (uint64_t(request->nPositionHigh) << 32);
      if (offset <= file.size && std::min<uint64_t>(request->cbRequested, file.size - offset) <= kMaxFileResponse) {
        bytes.resize(size_t(std::min<uint64_t>(request->cbRequested, file.size - offset)));
        ssize_t got;
        do { got = pread(fd, bytes.data(), bytes.size(), off_t(offset)); } while (got < 0 && errno == EINTR);
        if (got >= 0 && size_t(got) == bytes.size()) response.common.msgFlags = CB_RESPONSE_OK;
        else bytes.clear();
      }
    }
    close(fd); response.cbRequested = uint32_t(bytes.size()); response.requestedData = bytes.data();
    return c->ClientFileContentsResponse(c, &response);
  }
  bool startDownload(NSDictionary* value) {
    NSString* request = value[@"requestId"], *directory = value[@"directory"];
    if (![request isKindOfClass:NSString.class] || !request.length || request.length > 128 ||
        [request rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound ||
        ![directory isKindOfClass:NSString.class] || !directory.length || directory.length > 512 ||
        [directory rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound ||
        ![value[@"generation"] isKindOfClass:NSNumber.class]) { report(@"clipboard-invalid"); return true; }
    // This explicit main-process request already represents a committed user
    // transaction; leaving the window must not revoke its source generation.
    if (locked_ || !context_ || remote_.empty()) { report(@"clipboard-unavailable", request); return true; }
    const double generation = [value[@"generation"] doubleValue];
    if (!std::isfinite(generation) || std::floor(generation) != generation || generation != remoteGeneration_) { report(@"clipboard-stale", request); return true; }
    if (download_) { report(@"clipboard-file-busy", request); return true; }
    auto download = std::make_unique<Download>();
    download->id = request.UTF8String; download->directory = directory.UTF8String;
    download->generation = remoteGeneration_; download->files = remote_;
    uint64_t budget = kMaximumTransfer;
    if (value[@"budgetBytes"]) {
      id raw = value[@"budgetBytes"];
      if (![raw isKindOfClass:NSNumber.class] || CFGetTypeID((__bridge CFTypeRef)raw) == CFBooleanGetTypeID()) { report(@"clipboard-invalid", request); return true; }
      const double amount = [raw doubleValue];
      if (!std::isfinite(amount) || std::floor(amount) != amount || amount < 0 || amount > double(kMaximumTransfer)) { report(@"clipboard-invalid", request); return true; }
      budget = uint64_t(amount);
    }
    // Inspect the complete descriptor tree before creating even its directories.
    // A top-level folder has size zero and must not hide oversized descendants.
    for (const auto& file : download->files) {
      if (file.size > budget - download->total) { report(@"clipboard-too-large", request); return true; }
      download->total += file.size;
    }
    if (!prepareDownload(download->directory, download->files, download->roots)) { report(@"clipboard-invalid-destination", request); return true; }
    download->rootFd = open(download->directory.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (download->rootFd < 0) { report(@"clipboard-invalid-destination", request); return true; }
    if (serverFlags_ & CB_CAN_LOCK_CLIPDATA) {
      if (++nextLock_ == 0) ++nextLock_;
      CLIPRDR_LOCK_CLIPBOARD_DATA lock{}; lock.common.msgType = CB_LOCK_CLIPDATA; lock.clipDataId = nextLock_;
      if (context_->ClientLockClipboardData(context_, &lock) != CHANNEL_RC_OK) { report(@"clipboard-file-failed", request); return true; }
      download->lockId = nextLock_;
    }
    download_ = std::move(download); nextChunk(); return true;
  }
  void unlockDownload() {
    if (download_ && download_->lockId && context_) {
      CLIPRDR_UNLOCK_CLIPBOARD_DATA unlock{}; unlock.common.msgType = CB_UNLOCK_CLIPDATA; unlock.clipDataId = download_->lockId;
      (void)context_->ClientUnlockClipboardData(context_, &unlock);
    }
  }
  void cancelDownload(NSString* code) {
    if (!download_) return;
    NSString* request = [NSString stringWithUTF8String:download_->id.c_str()];
    unlockDownload(); download_.reset(); report(code, request);
  }
  void nextChunk() {
    if (!download_ || !context_) return;
    auto& d = *download_;
    while (d.index < d.files.size()) {
      const auto& file = d.files[d.index];
      if (file.directory) { ++d.index; continue; }
      if (d.fileFd < 0) {
        d.fileFd = createTarget(d.rootFd, file.name);
        if (d.fileFd < 0) { cancelDownload(@"clipboard-file-failed"); return; }
      }
      if (d.offset == file.size) { close(d.fileFd); d.fileFd = -1; d.offset = 0; ++d.index; continue; }
      d.requested = uint32_t(std::min<uint64_t>(kChunk, file.size - d.offset));
      if (++nextStream_ == 0) ++nextStream_; d.stream = nextStream_;
      CLIPRDR_FILE_CONTENTS_REQUEST request{}; request.common.msgType = CB_FILECONTENTS_REQUEST;
      request.streamId = d.stream; request.listIndex = uint32_t(d.index); request.dwFlags = FILECONTENTS_RANGE;
      request.nPositionLow = uint32_t(d.offset); request.nPositionHigh = uint32_t(d.offset >> 32);
      request.cbRequested = d.requested; request.haveClipDataId = d.lockId != 0; request.clipDataId = d.lockId;
      d.deadline = Clock::now() + std::chrono::seconds(30);
      if (context_->ClientFileContentsRequest(context_, &request) != CHANNEL_RC_OK) cancelDownload(@"clipboard-file-failed");
      return;
    }
    NSMutableArray* paths = [NSMutableArray array]; for (const auto& path : d.roots) [paths addObject:[NSString stringWithUTF8String:path.c_str()]];
    if (!writer_(@{@"type": @"clipboard-files-ready", @"requestId": [NSString stringWithUTF8String:d.id.c_str()], @"generation": @(d.generation), @"paths": paths})) { cancelDownload(@"clipboard-result-too-large"); return; }
    unlockDownload(); download_.reset();
  }
  static UINT serverFileContentsResponse(CliprdrClientContext* c, const CLIPRDR_FILE_CONTENTS_RESPONSE* response) {
    auto* s = self(c); if (!s) return CHANNEL_RC_OK;
    std::lock_guard<std::recursive_mutex> guard(s->mutex_);
    if (!s->download_ || response->streamId != s->download_->stream) return CHANNEL_RC_OK;
    auto& d = *s->download_;
    if (!(response->common.msgFlags & CB_RESPONSE_OK) || !response->cbRequested ||
        response->cbRequested > d.requested || response->cbRequested > kChunk || !response->requestedData || d.fileFd < 0) {
      s->cancelDownload(@"clipboard-file-failed"); return CHANNEL_RC_OK;
    }
    const uint8_t* data = response->requestedData; size_t remaining = response->cbRequested;
    while (remaining) {
      const ssize_t written = write(d.fileFd, data, remaining);
      if (written < 0 && errno == EINTR) continue;
      if (written <= 0) { s->cancelDownload(@"clipboard-file-failed"); return CHANNEL_RC_OK; }
      data += written; remaining -= size_t(written);
    }
    d.offset += response->cbRequested; d.done += response->cbRequested;
    s->nextChunk(); return CHANNEL_RC_OK;
  }
};
} // namespace tdclip
