#pragma once
// Bounded CLIPRDR file manifests. This layer never reads the OS pasteboard.
#import <Foundation/Foundation.h>
#include <freerdp/channels/cliprdr.h>
#include <freerdp/utils/cliprdr_utils.h>
#include <winpr/file.h>
#include <algorithm>
#include <cerrno>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <dirent.h>
#include <fcntl.h>
#include <map>
#include <set>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

namespace tdclip {
constexpr size_t kMaxFiles = 512, kMaxRoots = 64, kMaxDepth = 16;
constexpr uint64_t kMaxFileSize = uint64_t(1) << 40;
struct FileEntry {
  std::string name, path;
  uint64_t size = 0;
  bool directory = false;
  uint64_t device = 0, inode = 0;
  int64_t modifiedSeconds = 0, modifiedNanoseconds = 0;
};
struct Fd {
  int value;
  explicit Fd(int fd = -1) : value(fd) {}
  ~Fd() { if (value >= 0) close(value); }
  Fd(const Fd&) = delete;
  Fd& operator=(const Fd&) = delete;
  int release() { const int fd = value; value = -1; return fd; }
};
inline NSString* ns(const std::string& s) {
  return [[NSString alloc] initWithBytes:s.data() length:s.size() encoding:NSUTF8StringEncoding];
}
inline bool validUTF16(NSString* value) {
  if (!value) return false;
  for (NSUInteger i = 0; i < value.length; ++i) {
    const unichar c = [value characterAtIndex:i];
    if (c >= 0xd800 && c <= 0xdbff) {
      if (++i >= value.length) return false;
      const unichar low = [value characterAtIndex:i];
      if (low < 0xdc00 || low > 0xdfff) return false;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}
inline bool component(NSString* name) {
  if (!validUTF16(name) || !name.length || name.length > 259 ||
      [name isEqual:@"."] || [name isEqual:@".."] ||
      [name hasSuffix:@"."] || [name hasSuffix:@" "]) return false;
  for (NSUInteger i = 0; i < name.length; ++i) {
    const unichar c = [name characterAtIndex:i];
    if (c < 0x20 || c == 0x7f || [@"<>:\"/\\|?*" rangeOfString:[NSString stringWithCharacters:&c length:1]].location != NSNotFound) return false;
  }
  NSString* base = [[name componentsSeparatedByString:@"."][0] uppercaseString];
  if ([@[@"CON", @"PRN", @"AUX", @"NUL", @"CLOCK$"] containsObject:base]) return false;
  if (base.length == 4 && ([base hasPrefix:@"COM"] || [base hasPrefix:@"LPT"])) {
    const unichar suffix = [base characterAtIndex:3];
    if ((suffix >= '1' && suffix <= '9') || suffix == 0x00b9 || suffix == 0x00b2 || suffix == 0x00b3) return false;
  }
  return true;
}
inline std::string key(const std::string& name) {
  NSString* text = ns(name);
  if (!text) return {};
  return [[[text precomposedStringWithCanonicalMapping] lowercaseString] UTF8String];
}
inline bool relative(const std::string& name, std::vector<std::string>& parts) {
  parts.clear();
  NSString* text = ns(name);
  if (!validUTF16(text) || !text.length || text.length > 259) return false;
  NSArray<NSString*>* values = [text componentsSeparatedByString:@"\\"];
  if (values.count == 0 || values.count > kMaxDepth) return false;
  for (NSString* value in values) {
    if (!component(value)) return false;
    parts.emplace_back(value.UTF8String);
  }
  return true;
}
inline int openAbsolute(const std::string& path, int flags) {
  if (path.empty() || path[0] != '/' || path.find('\0') != std::string::npos || path.back() == '/') return -1;
  Fd current(open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC));
  if (current.value < 0) return -1;
  size_t start = 1;
  while (start < path.size()) {
    const size_t end = path.find('/', start);
    const bool last = end == std::string::npos;
    const std::string part = path.substr(start, last ? std::string::npos : end - start);
    if (part.empty() || part == "." || part == "..") return -1;
    const int next = openat(current.value, part.c_str(), (last ? flags : O_RDONLY | O_DIRECTORY) | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (next < 0) return -1;
    close(current.value); current.value = next;
    if (last) return current.release();
    start = end + 1;
  }
  return -1;
}
inline bool sameDirectory(const struct stat& first, const struct stat& last) {
  return first.st_dev == last.st_dev && first.st_ino == last.st_ino &&
    first.st_mtimespec.tv_sec == last.st_mtimespec.tv_sec && first.st_mtimespec.tv_nsec == last.st_mtimespec.tv_nsec &&
    first.st_ctimespec.tv_sec == last.st_ctimespec.tv_sec && first.st_ctimespec.tv_nsec == last.st_ctimespec.tv_nsec;
}
inline bool appendLocal(int fd, const std::string& path, const std::string& name,
                        std::vector<FileEntry>& entries, std::set<std::string>& names) {
  std::vector<std::string> parts;
  if (!relative(name, parts) || entries.size() >= kMaxFiles || !names.insert(key(name)).second) return false;
  struct stat info{};
  if (fstat(fd, &info) != 0 || (!S_ISREG(info.st_mode) && !S_ISDIR(info.st_mode)) ||
      info.st_size < 0 || (S_ISREG(info.st_mode) && uint64_t(info.st_size) > kMaxFileSize)) return false;
  FileEntry entry;
  entry.name = name; entry.path = path; entry.directory = S_ISDIR(info.st_mode);
  entry.size = entry.directory ? 0 : uint64_t(info.st_size);
  entry.device = uint64_t(info.st_dev); entry.inode = uint64_t(info.st_ino);
  entry.modifiedSeconds = info.st_mtimespec.tv_sec; entry.modifiedNanoseconds = info.st_mtimespec.tv_nsec;
  entries.push_back(entry);
  if (!entry.directory) return true;
  Fd duplicate(dup(fd));
  if (duplicate.value < 0) return false;
  DIR* directory = fdopendir(duplicate.value);
  if (!directory) return false;
  duplicate.release();
  std::vector<std::string> children;
  bool ok = true;
  errno = 0;
  while (dirent* child = readdir(directory)) {
    if (!strcmp(child->d_name, ".") || !strcmp(child->d_name, "..")) continue;
    if (!component([NSString stringWithUTF8String:child->d_name]) || children.size() >= kMaxFiles) { ok = false; break; }
    children.emplace_back(child->d_name);
    errno = 0;
  }
  if (errno != 0) ok = false;
  closedir(directory);
  if (!ok) return false;
  std::sort(children.begin(), children.end());
  for (const auto& child : children) {
    Fd input(openat(fd, child.c_str(), O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK));
    if (input.value < 0 || !appendLocal(input.value, path + "/" + child, name + "\\" + child, entries, names)) return false;
  }
  struct stat after{};
  return fstat(fd, &after) == 0 && sameDirectory(info, after);
}
inline bool serialize(const std::vector<FileEntry>& entries, std::vector<uint8_t>& wire) {
  wire.clear();
  if (entries.empty() || entries.size() > kMaxFiles) return false;
  std::vector<FILEDESCRIPTORW> descriptors(entries.size());
  for (size_t i = 0; i < entries.size(); ++i) {
    const auto& entry = entries[i];
    NSString* name = ns(entry.name);
    std::vector<std::string> parts;
    if (!relative(entry.name, parts)) return false;
    auto& descriptor = descriptors[i];
    descriptor.dwFlags = FD_ATTRIBUTES | FD_UNICODE | FD_PROGRESSUI;
    descriptor.dwFileAttributes = entry.directory ? FILE_ATTRIBUTE_DIRECTORY : FILE_ATTRIBUTE_NORMAL;
    if (!entry.directory) {
      descriptor.dwFlags |= FD_FILESIZE;
      descriptor.nFileSizeHigh = UINT32(entry.size >> 32); descriptor.nFileSizeLow = UINT32(entry.size);
    }
    [name getCharacters:reinterpret_cast<unichar*>(descriptor.cFileName) range:NSMakeRange(0, name.length)];
    descriptor.cFileName[name.length] = 0;
  }
  BYTE* bytes = nullptr; UINT32 length = 0;
  const UINT result = cliprdr_serialize_file_list_ex(CB_STREAM_FILECLIP_ENABLED | CB_HUGE_FILE_SUPPORT_ENABLED,
    descriptors.data(), UINT32(descriptors.size()), &bytes, &length);
  if (result != 0 || !bytes || length != 4 + entries.size() * 592) { free(bytes); return false; }
  wire.assign(bytes, bytes + length); free(bytes); return true;
}
inline bool localManifest(NSArray* inputs, std::vector<FileEntry>& out, std::vector<uint8_t>& wire) {
  out.clear(); wire.clear();
  if (![inputs isKindOfClass:NSArray.class] || inputs.count == 0 || inputs.count > kMaxRoots) return false;
  std::vector<FileEntry> entries;
  std::set<std::string> names;
  for (id input in inputs) {
    if (![input isKindOfClass:NSDictionary.class] || ![input[@"path"] isKindOfClass:NSString.class] ||
        ![input[@"name"] isKindOfClass:NSString.class] || !component(input[@"name"])) return false;
    NSString* path = input[@"path"];
    if (!validUTF16(path) || path.length > 4096 ||
        [path rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound) return false;
    const std::string absolute(path.UTF8String);
    Fd fd(openAbsolute(absolute, O_RDONLY));
    if (fd.value < 0 || !appendLocal(fd.value, absolute, [input[@"name"] UTF8String], entries, names)) return false;
  }
  std::vector<uint8_t> encoded;
  if (!serialize(entries, encoded)) return false;
  out.swap(entries); wire.swap(encoded); return true;
}
inline bool remoteManifest(const BYTE* bytes, size_t length, std::vector<FileEntry>& out) {
  out.clear();
  if (!bytes || length < 4 || length > 4 + kMaxFiles * 592) return false;
  const uint32_t count = uint32_t(bytes[0]) | uint32_t(bytes[1]) << 8 | uint32_t(bytes[2]) << 16 | uint32_t(bytes[3]) << 24;
  if (count == 0 || count > kMaxFiles || length != 4 + size_t(count) * 592) return false;
  FILEDESCRIPTORW* decoded = nullptr; UINT32 actual = 0;
  const UINT result = cliprdr_parse_file_list(bytes, UINT32(length), &decoded, &actual);
  if (result != 0 || !decoded || actual != count) { free(decoded); return false; }
  std::vector<FileEntry> entries;
  std::map<std::string, bool> names;
  size_t roots = 0;
  bool ok = true;
  for (size_t i = 0; i < count && ok; ++i) {
    const auto& descriptor = decoded[i];
    size_t units = 0;
    while (units < 260 && descriptor.cFileName[units] != 0) ++units;
    NSString* name = units < 260 ? [[NSString alloc] initWithCharacters:reinterpret_cast<const unichar*>(descriptor.cFileName) length:units] : nil;
    FileEntry entry;
    if (!validUTF16(name)) { ok = false; break; }
    entry.name = name.UTF8String;
    std::vector<std::string> parts;
    if (!relative(entry.name, parts) || !(descriptor.dwFlags & FD_ATTRIBUTES) ||
        (descriptor.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE))) { ok = false; break; }
    entry.directory = (descriptor.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    entry.size = uint64_t(descriptor.nFileSizeHigh) << 32 | descriptor.nFileSizeLow;
    if (entry.directory) entry.size = 0;
    else if (!(descriptor.dwFlags & FD_FILESIZE) || entry.size > kMaxFileSize) { ok = false; break; }
    const std::string identity = key(entry.name);
    if (!names.emplace(identity, entry.directory).second) { ok = false; break; }
    if (parts.size() == 1) { if (++roots > kMaxRoots) { ok = false; break; } }
    entries.push_back(entry);
  }
  // Descriptor order is the content-request index. Keep it unchanged while
  // validating parent relationships, even when a peer lists children first.
  for (const auto& entry : entries) {
    const std::string identity = key(entry.name);
    const size_t separator = identity.rfind('\\');
    if (separator == std::string::npos) continue;
    const auto parent = names.find(identity.substr(0, separator));
    if (parent == names.end() || !parent->second) { ok = false; break; }
  }
  free(decoded);
  if (!ok) return false;
  out.swap(entries); return true;
}
inline int openSource(const FileEntry& entry) {
  if (entry.directory) return -1;
  Fd fd(openAbsolute(entry.path, O_RDONLY));
  struct stat info{};
  if (fd.value < 0 || fstat(fd.value, &info) != 0 || !S_ISREG(info.st_mode) || info.st_size < 0 ||
      uint64_t(info.st_size) != entry.size || uint64_t(info.st_dev) != entry.device || uint64_t(info.st_ino) != entry.inode ||
      info.st_mtimespec.tv_sec != entry.modifiedSeconds || info.st_mtimespec.tv_nsec != entry.modifiedNanoseconds) return -1;
  return fd.release();
}
inline int relativeDirectory(int rootfd, const std::vector<std::string>& parts, size_t count) {
  Fd current(dup(rootfd));
  if (current.value < 0) return -1;
  for (size_t i = 0; i < count; ++i) {
    Fd next(openat(current.value, parts[i].c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW));
    if (next.value < 0) return -1;
    close(current.value); current.value = next.release();
  }
  return current.release();
}
inline int createTarget(int rootfd, const std::string& name) {
  std::vector<std::string> parts;
  struct stat info{};
  if (!relative(name, parts) || fstat(rootfd, &info) != 0 || !S_ISDIR(info.st_mode)) return -1;
  Fd parent(relativeDirectory(rootfd, parts, parts.size() - 1));
  if (parent.value < 0) return -1;
  return openat(parent.value, parts.back().c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
}
inline bool prepareDownload(std::string directory, const std::vector<FileEntry>& entries, std::vector<std::string>& rootPaths) {
  rootPaths.clear();
  if (entries.empty() || entries.size() > kMaxFiles) return false;
  Fd root(openAbsolute(directory, O_RDONLY | O_DIRECTORY));
  if (root.value < 0) return false;
  Fd duplicate(dup(root.value));
  if (duplicate.value < 0) return false;
  DIR* listing = fdopendir(duplicate.value);
  if (!listing) return false;
  duplicate.release();
  bool empty = true;
  errno = 0;
  while (dirent* child = readdir(listing)) if (strcmp(child->d_name, ".") && strcmp(child->d_name, "..")) { empty = false; break; }
  if (errno != 0) empty = false;
  closedir(listing);
  if (!empty) return false;
  std::vector<std::string> roots;
  std::map<std::string, bool> names;
  std::vector<const FileEntry*> directories;
  for (const auto& entry : entries) {
    std::vector<std::string> parts;
    if (!relative(entry.name, parts) || !names.emplace(key(entry.name), entry.directory).second || entry.size > kMaxFileSize) return false;
    if (parts.size() == 1) {
      if (roots.size() >= kMaxRoots) return false;
      roots.push_back(directory + "/" + parts[0]);
    }
    if (entry.directory) directories.push_back(&entry);
  }
  for (const auto& entry : entries) {
    const std::string identity = key(entry.name);
    const size_t separator = identity.rfind('\\');
    if (separator == std::string::npos) continue;
    const auto parent = names.find(identity.substr(0, separator));
    if (parent == names.end() || !parent->second) return false;
  }
  std::sort(directories.begin(), directories.end(), [](const FileEntry* first, const FileEntry* second) {
    return std::count(first->name.begin(), first->name.end(), '\\') < std::count(second->name.begin(), second->name.end(), '\\');
  });
  for (const auto* entry : directories) {
    std::vector<std::string> parts;
    if (!relative(entry->name, parts)) return false;
    Fd parent(relativeDirectory(root.value, parts, parts.size() - 1));
    if (parent.value < 0 || mkdirat(parent.value, parts.back().c_str(), 0700) != 0) return false;
  }
  // Regular files are created later by createTarget with O_EXCL.
  rootPaths.swap(roots); return true;
}
} // namespace tdclip
