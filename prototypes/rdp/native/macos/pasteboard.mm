#import <AppKit/AppKit.h>
#include <node_api.h>
#include <sys/stat.h>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

// Only file URLs cross this bridge. Session ownership, staging and file content
// transfers remain in the Electron main process and the RDP channel helper.
namespace {
constexpr size_t MaximumPath = 4096;
constexpr uint32_t MaximumFiles = 200;
const char* TestPrefix = "termdesk-rdp-test-";

napi_value Fail(napi_env env, const char* message) {
  napi_throw_error(env, nullptr, message);
  return nullptr;
}

bool ReadString(napi_env env, napi_value value, size_t maximum, std::string& result) {
  napi_valuetype type;
  size_t length = 0;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string ||
      napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok ||
      length == 0 || length > maximum) return false;
  std::vector<char> bytes(length + 1);
  size_t copied = 0;
  if (napi_get_value_string_utf8(env, value, bytes.data(), bytes.size(), &copied) != napi_ok || copied != length) return false;
  for (size_t index = 0; index < length; index++)
    if (static_cast<unsigned char>(bytes[index]) < 0x20 || bytes[index] == 0x7f) return false;
  result.assign(bytes.data(), length);
  return true;
}

NSPasteboard* Board(napi_env env, size_t count, napi_value* args, size_t index) {
  if (count <= index) {
    NSPasteboard* board = [NSPasteboard generalPasteboard];
    if (!board) Fail(env, "The pasteboard service is unavailable");
    return board;
  }
  std::string name;
  if (!ReadString(env, args[index], 128, name) || name.compare(0, std::strlen(TestPrefix), TestPrefix) != 0) {
    Fail(env, "Invalid isolated pasteboard name");
    return nil;
  }
  for (unsigned char character : name)
    if (!(character >= 'a' && character <= 'z') && !(character >= 'A' && character <= 'Z') &&
        !(character >= '0' && character <= '9') && character != '-' && character != '_') {
      Fail(env, "Invalid isolated pasteboard name");
      return nil;
    }
  NSString* text = [[NSString alloc] initWithBytes:name.data() length:name.size() encoding:NSUTF8StringEncoding];
  NSPasteboard* board = text ? [NSPasteboard pasteboardWithName:text] : nil;
  if (!board) Fail(env, "The pasteboard service is unavailable");
  return board;
}

bool AllowedFile(NSString* path) {
  if (!path || !path.isAbsolutePath) return false;
  const char* bytes = path.fileSystemRepresentation;
  if (!bytes || std::strlen(bytes) == 0 || std::strlen(bytes) > MaximumPath) return false;
  for (const unsigned char* cursor = reinterpret_cast<const unsigned char*>(bytes); *cursor; cursor++)
    if (*cursor < 0x20 || *cursor == 0x7f) return false;
  struct stat info;
  return lstat(bytes, &info) == 0 && !S_ISLNK(info.st_mode) && (S_ISREG(info.st_mode) || S_ISDIR(info.st_mode));
}

NSString* CanonicalFile(NSString* path) {
  if (!AllowedFile(path)) return nil;
  char* canonical = realpath(path.fileSystemRepresentation, nullptr);
  if (!canonical) return nil;
  NSString* result = [[NSFileManager defaultManager] stringWithFileSystemRepresentation:canonical length:std::strlen(canonical)];
  std::free(canonical);
  return AllowedFile(result) ? result : nil;
}

napi_value ReadFiles(napi_env env, napi_callback_info callback) {
  @autoreleasepool {
    if (![NSThread isMainThread]) return Fail(env, "Pasteboard access requires the main thread");
    size_t count = 2;
    napi_value args[2];
    if (napi_get_cb_info(env, callback, &count, args, nullptr, nullptr) != napi_ok || count > 1) return Fail(env, "Invalid pasteboard arguments");
    NSPasteboard* board = Board(env, count, args, 0);
    if (!board) return nullptr;
    napi_value result;
    if (napi_create_array(env, &result) != napi_ok) return nullptr;
    @try {
      NSArray<NSURL*>* urls = [board readObjectsForClasses:@[[NSURL class]] options:@{NSPasteboardURLReadingFileURLsOnlyKey:@YES}];
      if (urls.count > MaximumFiles) return Fail(env, "Too many clipboard files");
      NSMutableSet<NSString*>* seen = [NSMutableSet set];
      uint32_t index = 0;
      for (NSURL* raw in urls) {
        NSURL* url = raw.filePathURL;
        NSString* path = CanonicalFile(url.path);
        if (!path || [seen containsObject:path]) continue;
        [seen addObject:path];
        const char* bytes = path.fileSystemRepresentation;
        napi_value item;
        if (napi_create_string_utf8(env, bytes, NAPI_AUTO_LENGTH, &item) != napi_ok || napi_set_element(env, result, index++, item) != napi_ok) return nullptr;
      }
    } @catch (NSException* exception) { return Fail(env, "Unable to read clipboard file URLs"); }
    return result;
  }
}

napi_value WriteFiles(napi_env env, napi_callback_info callback) {
  @autoreleasepool {
    if (![NSThread isMainThread]) return Fail(env, "Pasteboard access requires the main thread");
    size_t count = 3;
    napi_value args[3];
    if (napi_get_cb_info(env, callback, &count, args, nullptr, nullptr) != napi_ok || count < 1 || count > 2) return Fail(env, "Invalid pasteboard arguments");
    bool array = false;
    uint32_t length = 0;
    if (napi_is_array(env, args[0], &array) != napi_ok || !array || napi_get_array_length(env, args[0], &length) != napi_ok || length > MaximumFiles) return Fail(env, "Invalid clipboard file list");
    NSMutableArray<NSURL*>* urls = [NSMutableArray array];
    NSMutableSet<NSString*>* seen = [NSMutableSet set];
    for (uint32_t index = 0; index < length; index++) {
      napi_value item;
      std::string path;
      if (napi_get_element(env, args[0], index, &item) != napi_ok || !ReadString(env, item, MaximumPath, path)) return Fail(env, "Invalid clipboard file path");
      NSString* text = [[NSString alloc] initWithBytes:path.data() length:path.size() encoding:NSUTF8StringEncoding];
      // Test the supplied path before normalizing so a symlink endpoint cannot
      // disappear through URL normalization. Do not recurse or read contents.
      if (!AllowedFile(text)) return Fail(env, "Clipboard files must be existing files or directories without symbolic links");
      text = CanonicalFile(text);
      if (!text) return Fail(env, "Invalid clipboard file path");
      if (![seen containsObject:text]) {
        [seen addObject:text];
        [urls addObject:[NSURL fileURLWithPath:text]];
      }
    }
    NSPasteboard* board = Board(env, count, args, 1);
    if (!board) return nullptr;
    @try {
      [board prepareForNewContentsWithOptions:NSPasteboardContentsCurrentHostOnly];
      if (urls.count && ![board writeObjects:urls]) return Fail(env, "Unable to write clipboard file URLs");
      napi_value result;
      if (napi_create_int64(env, board.changeCount, &result) != napi_ok) return nullptr;
      return result;
    } @catch (NSException* exception) { return Fail(env, "Unable to write clipboard file URLs"); }
  }
}

napi_value ReadChangeCount(napi_env env, napi_callback_info callback) {
  @autoreleasepool {
    if (![NSThread isMainThread]) return Fail(env, "Pasteboard access requires the main thread");
    size_t count = 2;
    napi_value args[2];
    if (napi_get_cb_info(env, callback, &count, args, nullptr, nullptr) != napi_ok || count > 1) return Fail(env, "Invalid pasteboard arguments");
    NSPasteboard* board = Board(env, count, args, 0);
    if (!board) return nullptr;
    napi_value result;
    if (napi_create_int64(env, board.changeCount, &result) != napi_ok) return nullptr;
    return result;
  }
}

napi_value Initialize(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
    {"readFiles", nullptr, ReadFiles, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"writeFiles", nullptr, WriteFiles, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"readChangeCount", nullptr, ReadChangeCount, nullptr, nullptr, nullptr, napi_default, nullptr}
  };
  if (napi_define_properties(env, exports, 3, properties) != napi_ok) return nullptr;
  return exports;
}
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, Initialize)
