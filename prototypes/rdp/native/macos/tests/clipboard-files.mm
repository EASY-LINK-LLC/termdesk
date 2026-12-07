#import <Foundation/Foundation.h>
#include "../clipboard_files.hpp"
#include <cassert>
#include <fstream>
#include <iostream>
#include <limits.h>
using namespace tdclip;
static std::string real(NSString* path) { char buffer[PATH_MAX]; assert(realpath(path.fileSystemRepresentation, buffer)); return buffer; }
static void write(const std::string& path, const std::string& value) { std::ofstream file(path); file << value; assert(file.good()); }
static std::vector<uint8_t> packed(std::vector<FileEntry> files) { std::vector<uint8_t> wire; assert(serialize(files,wire)); return wire; }
int main() { @autoreleasepool {
  NSString* temp = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
  assert([[NSFileManager defaultManager] createDirectoryAtPath:temp withIntermediateDirectories:YES attributes:nil error:nil]);
  const std::string base = real(temp);
  assert(mkdir((base+"/tree").c_str(),0700)==0); assert(mkdir((base+"/tree/empty").c_str(),0700)==0);
  write(base+"/tree/中文.txt","fixture"); write(base+"/zero","");
  std::vector<FileEntry> entries; std::vector<uint8_t> wire;
  NSArray* inputs=@[@{@"path":ns(base+"/tree"),@"name":@"文件夹"},@{@"path":ns(base+"/zero"),@"name":@"zero"}];
  assert(localManifest(inputs,entries,wire)); assert(entries.size()==4); assert(entries[0].directory); assert(entries[3].size==0);
  std::vector<FileEntry> remote; assert(remoteManifest(wire.data(),wire.size(),remote)); assert(remote.size()==entries.size());
  for(size_t i=0;i<entries.size();++i){assert(entries[i].name==remote[i].name);assert(entries[i].size==remote[i].size);assert(entries[i].directory==remote[i].directory);}
  Fd source(openSource(entries[2])); assert(source.value>=0); char data[7];assert(read(source.value,data,7)==7);assert(std::string(data,7)=="fixture");
  assert(mkdir((base+"/download").c_str(),0700)==0);std::vector<std::string> roots;
  assert(prepareDownload(base+"/download",remote,roots));assert(roots.size()==2);
  Fd download(openAbsolute(base+"/download",O_RDONLY|O_DIRECTORY));Fd destination(createTarget(download.value,remote[2].name));assert(destination.value>=0);
  assert(write(destination.value,"fixture",7)==7);assert(createTarget(download.value,remote[2].name)<0);
  assert(!prepareDownload(base+"/download",remote,roots));assert(createTarget(download.value,"..\\escape")<0);
  assert(symlink((base+"/tree").c_str(),(base+"/link").c_str())==0);
  assert(!localManifest(@[@{@"path":ns(base+"/link"),@"name":@"link"}],remote,wire));
  assert(!localManifest(@[@{@"path":ns(base+"/link/中文.txt"),@"name":@"name.txt"}],remote,wire));
  assert(symlink((base+"/zero").c_str(),(base+"/tree/linked").c_str())==0);
  assert(!localManifest(inputs,remote,wire));assert(unlink((base+"/tree/linked").c_str())==0);
  for(NSString* name in @[@"..",@"a/b",@"NUL.txt",@"COM1",@"trailing.",@"a:b",@"\\absolute",@"a?b"])
    assert(!localManifest(@[@{@"path":ns(base+"/zero"),@"name":name}],remote,wire));
  assert(!localManifest(@[@{@"path":ns(base+"/zero"),@"name":@"Case"},@{@"path":ns(base+"/zero"),@"name":@"case"}],remote,wire));
  assert(localManifest(inputs,entries,wire));
  auto malformed=wire;malformed.pop_back();assert(!remoteManifest(malformed.data(),malformed.size(),remote));
  malformed=wire;malformed[4+36+1]|=4;assert(!remoteManifest(malformed.data(),malformed.size(),remote));
  malformed=wire;malformed[0]=1;malformed[1]=2;assert(!remoteManifest(malformed.data(),malformed.size(),remote));
  assert(!localManifest(@[@{@"path":[ns(base+"/zero") stringByAppendingString:[NSString stringWithCharacters:(const unichar[]){0} length:1]],@"name":@"zero"}],remote,malformed));
  malformed=wire;malformed.insert(malformed.end(),592,0);assert(!remoteManifest(malformed.data(),malformed.size(),remote));
  std::vector<FileEntry> invalid={FileEntry{"missing\\child","",0,false}};auto packet=packed(invalid);assert(!remoteManifest(packet.data(),packet.size(),remote));
  invalid={FileEntry{"case","",0,false},FileEntry{"CASE","",0,false}};packet=packed(invalid);assert(!remoteManifest(packet.data(),packet.size(),remote));
  // Parent relationships do not alter the channel's descriptor indexes.
  invalid={FileEntry{"folder\\child","",0,false},FileEntry{"folder","",0,true}};
  packet=packed(invalid);assert(remoteManifest(packet.data(),packet.size(),remote));assert(remote[0].name=="folder\\child");
  assert(mkdir((base+"/unordered").c_str(),0700)==0);assert(prepareDownload(base+"/unordered",remote,roots));
  Fd unordered(openAbsolute(base+"/unordered",O_RDONLY|O_DIRECTORY));Fd nested(createTarget(unordered.value,remote[0].name));assert(nested.value>=0);
  // A source replacement, symlink swap, same-size modification or parent symlink must fail closed.
  const FileEntry selected=entries[2];assert(unlink(selected.path.c_str())==0);write(selected.path,"changed");assert(openSource(selected)<0);
  assert(unlink(selected.path.c_str())==0);assert(symlink((base+"/zero").c_str(),selected.path.c_str())==0);assert(openSource(selected)<0);
  assert(mkdir((base+"/safe").c_str(),0700)==0);Fd safe(openAbsolute(base+"/safe",O_RDONLY|O_DIRECTORY));
  assert(symlink((base+"/tree").c_str(),(base+"/safe/link").c_str())==0);assert(createTarget(safe.value,"link\\escape")<0);
  std::vector<FileEntry> huge={FileEntry{"large.bin","",uint64_t(1)<<32,false}};packet=packed(huge);assert(remoteManifest(packet.data(),packet.size(),remote));assert(remote[0].size==(uint64_t(1)<<32));
  assert([[NSFileManager defaultManager] removeItemAtPath:temp error:nil]);
  std::cout<<"CLIPRDR file manifest checks passed\n";
}}
