#import <Foundation/Foundation.h>
#include "../clipboard_bridge.hpp"
#include <cassert>
#include <fstream>
#include <iostream>
#include <limits.h>
using namespace tdclip;
namespace {
struct Fixture {
  CliprdrClientContext context{};
  NSMutableArray<NSDictionary*>* events = [NSMutableArray array];
  std::vector<std::vector<UINT32>> formats;
  std::vector<CLIPRDR_FILE_CONTENTS_REQUEST> requests;
  std::vector<CLIPRDR_FORMAT_DATA_REQUEST> dataRequests;
  std::vector<uint8_t> lastData, lastFile;
  UINT16 lastDataFlags = 0, lastFileFlags = 0;
  uint32_t lastStream = 0;
  size_t unlocks = 0;
  ClipboardBridge bridge;
  static Fixture* from(CliprdrClientContext* c) { return static_cast<Fixture*>(c->handle); }
  explicit Fixture(bool canLock=true) : bridge([this](NSDictionary* value) { [events addObject:[value copy]]; return true; }) {
    context.handle = this;
    context.ClientCapabilities = [](CliprdrClientContext*, const CLIPRDR_CAPABILITIES*) -> UINT { return CHANNEL_RC_OK; };
    context.ClientFormatList = [](CliprdrClientContext* c, const CLIPRDR_FORMAT_LIST* value) -> UINT {
      std::vector<UINT32> list; for(uint32_t i=0;i<value->numFormats;++i)list.push_back(value->formats[i].formatId);
      from(c)->formats.push_back(list); return CHANNEL_RC_OK;
    };
    context.ClientFormatListResponse = [](CliprdrClientContext*, const CLIPRDR_FORMAT_LIST_RESPONSE*) -> UINT { return CHANNEL_RC_OK; };
    context.ClientFormatDataRequest = [](CliprdrClientContext* c, const CLIPRDR_FORMAT_DATA_REQUEST* value) -> UINT { from(c)->dataRequests.push_back(*value); return CHANNEL_RC_OK; };
    context.ClientFormatDataResponse = [](CliprdrClientContext* c, const CLIPRDR_FORMAT_DATA_RESPONSE* value) -> UINT {
      auto* f=from(c);f->lastDataFlags=value->common.msgFlags;f->lastData.clear();
      if(value->common.dataLen&&value->requestedFormatData)f->lastData.assign(value->requestedFormatData,value->requestedFormatData+value->common.dataLen);
      return CHANNEL_RC_OK;
    };
    context.ClientFileContentsRequest = [](CliprdrClientContext* c, const CLIPRDR_FILE_CONTENTS_REQUEST* value) -> UINT { from(c)->requests.push_back(*value);return CHANNEL_RC_OK; };
    context.ClientFileContentsResponse = [](CliprdrClientContext* c, const CLIPRDR_FILE_CONTENTS_RESPONSE* value) -> UINT {
      auto* f=from(c);f->lastFileFlags=value->common.msgFlags;f->lastStream=value->streamId;f->lastFile.clear();
      if(value->cbRequested&&value->requestedData)f->lastFile.assign(value->requestedData,value->requestedData+value->cbRequested);
      return CHANNEL_RC_OK;
    };
    context.ClientLockClipboardData = [](CliprdrClientContext*, const CLIPRDR_LOCK_CLIPBOARD_DATA*) -> UINT { return CHANNEL_RC_OK; };
    context.ClientUnlockClipboardData = [](CliprdrClientContext* c, const CLIPRDR_UNLOCK_CLIPBOARD_DATA*) -> UINT { ++from(c)->unlocks;return CHANNEL_RC_OK; };
    bridge.attach(&context);
    CLIPRDR_GENERAL_CAPABILITY_SET general{};general.capabilitySetType=CB_CAPSTYPE_GENERAL;general.capabilitySetLength=CB_CAPSTYPE_GENERAL_LEN;general.version=CB_CAPS_VERSION_2;
    general.generalFlags=CB_STREAM_FILECLIP_ENABLED|CB_USE_LONG_FORMAT_NAMES|CB_HUGE_FILE_SUPPORT_ENABLED|(canLock?CB_CAN_LOCK_CLIPDATA:0);
    CLIPRDR_CAPABILITIES caps{};caps.cCapabilitiesSets=1;caps.capabilitySets=reinterpret_cast<CLIPRDR_CAPABILITY_SET*>(&general);
    assert(context.ServerCapabilities(&context,&caps)==CHANNEL_RC_OK);
    CLIPRDR_MONITOR_READY ready{};assert(context.MonitorReady(&context,&ready)==CHANNEL_RC_OK);
    // Complete the protocol handshake even before foreground clipboard ownership.
    assert(formats.size()==1&&formats[0].empty());
    bridge.setEnabled(true);assert(formats.size()==1);ack();[events removeAllObjects];
  }
  ~Fixture(){bridge.detach();}
  void ack(UINT16 flags=CB_RESPONSE_OK){CLIPRDR_FORMAT_LIST_RESPONSE response{};response.common.msgFlags=flags;assert(context.ServerFormatListResponse(&context,&response)==CHANNEL_RC_OK);}
  void setText(NSString* text,uint64_t generation){assert(bridge.command(@{@"type":@"clipboard-set",@"generation":@(generation),@"text":text}));}
  NSArray* eventsOf(NSString* type){NSMutableArray* values=[NSMutableArray array];for(NSDictionary* event in events)if([event[@"type"] isEqual:type])[values addObject:event];return values;}
  void remoteList(bool files){CLIPRDR_FORMAT format{};format.formatId=files?0xc123:CF_UNICODETEXT;format.formatName=files?const_cast<char*>("FileGroupDescriptorW"):nullptr;CLIPRDR_FORMAT_LIST list{};list.numFormats=1;list.formats=&format;assert(context.ServerFormatList(&context,&list)==CHANNEL_RC_OK);}
  void remoteData(const std::vector<uint8_t>& data){CLIPRDR_FORMAT_DATA_RESPONSE response{};response.common.msgFlags=CB_RESPONSE_OK;response.common.dataLen=uint32_t(data.size());response.requestedFormatData=data.data();assert(context.ServerFormatDataResponse(&context,&response)==CHANNEL_RC_OK);}
  void remoteText(NSString* text){std::vector<uint8_t> data((text.length+1)*2);for(NSUInteger i=0;i<text.length;++i){unichar c=[text characterAtIndex:i];data[i*2]=c&255;data[i*2+1]=c>>8;}remoteData(data);}
  void remoteFiles(const std::vector<FileEntry>& files){std::vector<uint8_t> data;assert(serialize(files,data));remoteList(true);remoteData(data);}
  void fileResponse(uint32_t stream,const uint8_t* data,uint32_t length){CLIPRDR_FILE_CONTENTS_RESPONSE response{};response.common.msgFlags=CB_RESPONSE_OK;response.streamId=stream;response.cbRequested=length;response.requestedData=data;assert(context.ServerFileContentsResponse(&context,&response)==CHANNEL_RC_OK);}
};
std::string temporary(){NSString* path=[NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];assert([[NSFileManager defaultManager] createDirectoryAtPath:path withIntermediateDirectories:YES attributes:nil error:nil]);char real[PATH_MAX];assert(realpath(path.fileSystemRepresentation,real));return real;}
void writeFile(const std::string& path,const std::string& value){std::ofstream stream(path);stream<<value;assert(stream.good());}
std::string readFile(const std::string& path){std::ifstream stream(path);return std::string(std::istreambuf_iterator<char>(stream),std::istreambuf_iterator<char>());}
void clean(const std::string& path){assert([[NSFileManager defaultManager] removeItemAtPath:ns(path) error:nil]);}
void publication(){
 Fixture f;
 f.setText(@"第一份",1);assert(f.eventsOf(@"clipboard-published").count==0);
 f.setText(@"superseded",2);f.setText(@"latest",3);
 NSArray* published=f.eventsOf(@"clipboard-published");assert(published.count==1&&[published[0][@"generation"] intValue]==2&&![published[0][@"success"] boolValue]);
 f.ack();published=f.eventsOf(@"clipboard-published");assert(published.count==2&&[published[1][@"generation"] intValue]==1&&[published[1][@"success"] boolValue]);
 f.ack();published=f.eventsOf(@"clipboard-published");assert(published.count==3&&[published[2][@"generation"] intValue]==3&&[published[2][@"success"] boolValue]);
 CLIPRDR_FORMAT_DATA_REQUEST request{};request.requestedFormatId=CF_UNICODETEXT;f.context.ServerFormatDataRequest(&f.context,&request);
 assert(f.lastDataFlags==CB_RESPONSE_OK&&f.lastData.size()==14);
 f.bridge.setEnabled(false);f.context.ServerFormatDataRequest(&f.context,&request);assert(f.lastDataFlags==CB_RESPONSE_FAIL);
 f.remoteList(false);const size_t before=f.dataRequests.size();assert(before==0);f.bridge.setEnabled(true);assert(f.dataRequests.size()==1);f.remoteText(@"remote");assert(f.eventsOf(@"clipboard-text").count==1);
}
void textValidation(){
 assert(validText(@"中文 😀"));assert(validText([@"x" stringByPaddingToLength:4096 withString:@"x" startingAtIndex:0]));
 assert(!validText([@"x" stringByPaddingToLength:4097 withString:@"x" startingAtIndex:0]));
 const unichar nul[]={65,0,66},high[]={0xd800},low[]={0xdc00};
 for(NSString* value in @[[NSString stringWithCharacters:nul length:3],[NSString stringWithCharacters:high length:1],[NSString stringWithCharacters:low length:1]])assert(!validText(value));
 Fixture f;f.setText([NSString stringWithCharacters:nul length:3],1);f.setText([NSString stringWithCharacters:high length:1],2);
 assert(f.eventsOf(@"clipboard-published").count==2);for(NSDictionary* event in f.eventsOf(@"clipboard-published"))assert(![event[@"success"] boolValue]);
 f.remoteList(false);f.remoteText([NSString stringWithCharacters:nul length:3]);assert(f.eventsOf(@"clipboard-text").count==0);assert(f.eventsOf(@"clipboard-error").count==3);
 // A newer offer can arrive while the previous data request is in flight. Its
 // response must never be labeled as the new clipboard generation.
 f.remoteList(false);assert(f.dataRequests.size()==2);f.remoteList(false);f.remoteText(@"stale");assert(f.eventsOf(@"clipboard-text").count==0);assert(f.dataRequests.size()==3);f.remoteText(@"fresh");
 NSDictionary* observed=f.eventsOf(@"clipboard-text").lastObject;assert([observed[@"text"] isEqual:@"fresh"]&&[observed[@"generation"] intValue]==3);
 f.remoteList(false);f.bridge.setEnabled(false);f.remoteText(@"hidden");assert(f.eventsOf(@"clipboard-text").count==1);
}
void focusAfterLocalPrompt(){
 Fixture f;
 f.setText(@"local",1);f.ack();
 f.remoteList(false);f.remoteText(@"remote");
 const auto offers=f.formats.size(), reads=f.dataRequests.size();
 f.bridge.setEnabled(false);f.bridge.setEnabled(true);
 assert(f.formats.size()==offers);
 assert(f.dataRequests.size()==reads);
 f.bridge.setEnabled(false);f.remoteList(false);
 f.bridge.setEnabled(true);assert(f.dataRequests.size()==reads+1);
 f.remoteText(@"updated");
 assert(f.eventsOf(@"clipboard-text").count==2);
 f.remoteList(false);f.remoteData({1});
 assert(f.eventsOf(@"clipboard-error").count==1);
 f.bridge.setEnabled(false);f.bridge.setEnabled(true);
 assert(f.dataRequests.size()==reads+2);
 f.remoteList(false);f.remoteText(@"recovered");
 assert(f.eventsOf(@"clipboard-text").count==3);
}
void copyIntent(){
 Fixture f;f.bridge.command(@{@"type":@"clipboard-copy-intent"});f.bridge.setEnabled(false);
 f.remoteList(false);assert(f.dataRequests.size()==1);f.remoteText(@"explicit copy");
 assert(f.eventsOf(@"clipboard-text").count==1);
 assert([f.eventsOf(@"clipboard-text").lastObject[@"generation"] intValue]==1);
 f.remoteList(false);assert(f.dataRequests.size()==1);assert(f.eventsOf(@"clipboard-text").count==1);
 // An old response cannot consume or be mislabeled with a newer copy intent.
 Fixture old;old.remoteList(false);assert(old.dataRequests.size()==1);
 old.bridge.command(@{@"type":@"clipboard-copy-intent"});old.bridge.setEnabled(false);old.remoteList(false);
 old.remoteText(@"old pending response");assert(old.eventsOf(@"clipboard-text").count==0);assert(old.dataRequests.size()==2);
 old.remoteText(@"new explicit copy");assert(old.eventsOf(@"clipboard-text").count==1);
 NSDictionary* event=old.eventsOf(@"clipboard-text").lastObject;
 assert([event[@"generation"] intValue]==2&&[event[@"text"] isEqual:@"new explicit copy"]);
 old.remoteList(false);assert(old.dataRequests.size()==2);
 Fixture locked;locked.bridge.command(@{@"type":@"clipboard-copy-intent"});locked.bridge.setEnabled(false);locked.remoteList(false);
 assert(locked.dataRequests.size()==1);locked.bridge.setLocked(true);locked.bridge.setLocked(false);locked.remoteText(@"must stay hidden");
 assert(locked.eventsOf(@"clipboard-text").count==0);locked.remoteList(false);assert(locked.dataRequests.size()==1);
}
void localFiles(){
 const std::string path=temporary();writeFile(path+"/local.txt","fixture");
 Fixture f;assert(f.bridge.command(@{@"type":@"clipboard-set",@"generation":@1,@"files":@[@{@"path":ns(path+"/local.txt"),@"name":@"local.txt"}]}));f.ack();
 f.bridge.setEnabled(false);
 CLIPRDR_FILE_CONTENTS_REQUEST request{};request.streamId=7;request.listIndex=0;request.dwFlags=FILECONTENTS_RANGE;request.cbRequested=3;
 f.context.ServerFileContentsRequest(&f.context,&request);assert(f.lastFileFlags==CB_RESPONSE_OK&&std::string(f.lastFile.begin(),f.lastFile.end())=="fix");
 request.cbRequested=1024*1024;f.context.ServerFileContentsRequest(&f.context,&request);assert(f.lastFileFlags==CB_RESPONSE_OK&&std::string(f.lastFile.begin(),f.lastFile.end())=="fixture");
 request.cbRequested=8;request.dwFlags=FILECONTENTS_SIZE;f.context.ServerFileContentsRequest(&f.context,&request);assert(f.lastFileFlags==CB_RESPONSE_OK&&f.lastFile.size()==8&&f.lastFile[0]==7);
 request.dwFlags=FILECONTENTS_RANGE;request.cbRequested=2;request.nPositionLow=6;f.context.ServerFileContentsRequest(&f.context,&request);assert(f.lastFileFlags==CB_RESPONSE_OK&&f.lastFile.size()==1&&f.lastFile[0]=='e');
 f.bridge.setLocked(true);f.context.ServerFileContentsRequest(&f.context,&request);assert(f.lastFileFlags==CB_RESPONSE_FAIL);
 clean(path);
}
void lockedLocalSnapshot(){
 const std::string path=temporary();writeFile(path+"/local.txt","fixture");Fixture f;
 assert(f.bridge.command(@{@"type":@"clipboard-set",@"generation":@1,@"files":@[@{@"path":ns(path+"/local.txt"),@"name":@"local.txt"}]}));f.ack();
 CLIPRDR_LOCK_CLIPBOARD_DATA lock{};lock.clipDataId=42;f.context.ServerLockClipboardData(&f.context,&lock);
 f.setText(@"replacement text",2);f.ack();f.bridge.setEnabled(false);
 CLIPRDR_FILE_CONTENTS_REQUEST request{};request.streamId=8;request.listIndex=0;request.dwFlags=FILECONTENTS_RANGE;request.cbRequested=7;
 f.context.ServerFileContentsRequest(&f.context,&request);assert(f.lastFileFlags==CB_RESPONSE_FAIL);
 request.haveClipDataId=true;request.clipDataId=42;f.context.ServerFileContentsRequest(&f.context,&request);
 assert(f.lastFileFlags==CB_RESPONSE_OK&&std::string(f.lastFile.begin(),f.lastFile.end())=="fixture");
 f.bridge.setLocked(true);f.context.ServerFileContentsRequest(&f.context,&request);assert(f.lastFileFlags==CB_RESPONSE_FAIL);
 f.bridge.setLocked(false);CLIPRDR_UNLOCK_CLIPBOARD_DATA unlock{};unlock.clipDataId=42;f.context.ServerUnlockClipboardData(&f.context,&unlock);
 f.context.ServerFileContentsRequest(&f.context,&request);assert(f.lastFileFlags==CB_RESPONSE_FAIL);clean(path);
}
void download(){
 const std::string path=temporary();
 Fixture f;f.remoteFiles({FileEntry{"folder","",0,true},FileEntry{"folder\\中文.txt","",7,false},FileEntry{"zero","",0,false}});
 NSDictionary* offer=f.eventsOf(@"clipboard-files").lastObject;assert([offer[@"files"] count]==2&&[offer[@"generation"] intValue]==1);
 assert(f.bridge.command(@{@"type":@"clipboard-files-request",@"requestId":@"fixture-request",@"generation":@1,@"directory":ns(path)}));
 assert(f.requests.size()==1&&f.requests[0].listIndex==1&&f.requests[0].cbRequested==7&&f.requests[0].haveClipDataId);
 const uint8_t bytes[]={'f','i','x','t','u','r','e'};
 f.fileResponse(f.requests[0].streamId+100,bytes,7);assert(readFile(path+"/folder/中文.txt").empty());
 f.fileResponse(f.requests[0].streamId,bytes,3);assert(f.requests.size()==2&&f.requests[1].nPositionLow==3&&f.requests[1].cbRequested==4);
 f.bridge.setEnabled(false); // Leaving the native view must not revoke an authorized transfer.
 f.fileResponse(f.requests[1].streamId,bytes+3,4);
 NSDictionary* ready=f.eventsOf(@"clipboard-files-ready").lastObject;assert(ready&&[ready[@"requestId"] isEqual:@"fixture-request"]&&[ready[@"paths"] count]==2);assert([ready[@"paths"][0] isEqual:ns(path+"/folder")]);
 assert(readFile(path+"/folder/中文.txt")=="fixture");struct stat zero{};assert(stat((path+"/zero").c_str(),&zero)==0&&zero.st_size==0);assert(f.unlocks==1);
 f.fileResponse(f.requests[1].streamId,bytes,4);assert(readFile(path+"/folder/中文.txt")=="fixture");clean(path);
}
void downloadAfterLeaving(){
 const std::string path=temporary();Fixture f;f.remoteFiles({FileEntry{"file.txt","",4,false}});f.bridge.setEnabled(false);
 assert(f.bridge.command(@{@"type":@"clipboard-files-request",@"requestId":@"committed",@"generation":@1,@"directory":ns(path)}));
 assert(f.requests.size()==1);const uint8_t bytes[]={'f','i','l','e'};f.fileResponse(f.requests[0].streamId,bytes,4);
 assert(readFile(path+"/file.txt")=="file"&&f.eventsOf(@"clipboard-files-ready").count==1);clean(path);
 const std::string blocked=temporary();Fixture locked;locked.remoteFiles({FileEntry{"file.txt","",4,false}});locked.bridge.setEnabled(false);locked.bridge.setLocked(true);
 locked.bridge.command(@{@"type":@"clipboard-files-request",@"requestId":@"blocked",@"generation":@1,@"directory":ns(blocked)});
 assert(locked.requests.empty());assert([locked.eventsOf(@"clipboard-error").lastObject[@"code"] isEqual:@"clipboard-unavailable"]);clean(blocked);
}
void cancelTransaction(){
 const std::string first=temporary(),second=temporary();Fixture f;f.remoteFiles({FileEntry{"file.txt","",4,false}});
 f.bridge.command(@{@"type":@"clipboard-files-request",@"requestId":@"first",@"generation":@1,@"directory":ns(first)});
 assert(f.requests.size()==1);const uint32_t oldStream=f.requests[0].streamId;
 f.bridge.command(@{@"type":@"clipboard-cancel",@"requestId":@"unknown"});
 NSDictionary* ack=f.eventsOf(@"clipboard-error").lastObject;assert([ack[@"requestId"] isEqual:@"unknown"]&&[ack[@"code"] isEqual:@"clipboard-cancelled"]);
 // An unknown cancellation is acknowledged without cancelling this transaction.
 const uint8_t bytes[]={'f','i','l','e'};f.fileResponse(oldStream,bytes,2);assert(f.requests.size()==2);const uint32_t cancelledStream=f.requests[1].streamId;
 f.bridge.command(@{@"type":@"clipboard-cancel",@"requestId":@"first"});assert(f.unlocks==1);
 ack=f.eventsOf(@"clipboard-error").lastObject;assert([ack[@"requestId"] isEqual:@"first"]&&[ack[@"code"] isEqual:@"clipboard-cancelled"]);
 f.fileResponse(cancelledStream,bytes+2,2);assert(readFile(first+"/file.txt")=="fi");assert(f.eventsOf(@"clipboard-files-ready").count==0);
 f.bridge.command(@{@"type":@"clipboard-cancel",@"requestId":@"first"}); // repeated ack cannot poison a future request
 f.bridge.setEnabled(false);
 f.bridge.command(@{@"type":@"clipboard-files-request",@"requestId":@"second",@"generation":@1,@"directory":ns(second)});
 assert(f.requests.size()==3&&f.requests[2].streamId!=cancelledStream);const uint32_t newStream=f.requests[2].streamId;
 f.fileResponse(cancelledStream,bytes,2);assert(readFile(second+"/file.txt").empty());
 f.fileResponse(newStream,bytes,4);assert(readFile(second+"/file.txt")=="file");assert(f.eventsOf(@"clipboard-files-ready").count==1);
 assert([f.eventsOf(@"clipboard-files-ready").lastObject[@"requestId"] isEqual:@"second"]);assert(f.unlocks==2);
 clean(first);clean(second);
}
void transferBudgets(){
 constexpr uint64_t GiB=uint64_t(1024)*1024*1024;
 const std::string oversized=temporary();Fixture large;
 large.remoteFiles({FileEntry{"folder","",0,true},FileEntry{"folder\\first.bin","",4*GiB,false},FileEntry{"folder\\second.bin","",4*GiB+1,false}});
 large.bridge.command(@{@"type":@"clipboard-files-request",@"requestId":@"oversized-tree",@"generation":@1,@"directory":ns(oversized)});
 assert([large.eventsOf(@"clipboard-error").lastObject[@"code"] isEqual:@"clipboard-too-large"]);
 assert(large.requests.empty()&&large.eventsOf(@"clipboard-files-ready").count==0);
 assert([[NSFileManager defaultManager] contentsOfDirectoryAtPath:ns(oversized) error:nil].count==0);clean(oversized);
 // A caller can lower the budget, but can never raise or fractionalize it.
 for(id budget in @[@0,@63,@(8*GiB+1),@1.5,@(-1),@"64",@YES]){
  const std::string path=temporary();Fixture f;
  f.remoteFiles({FileEntry{"folder","",0,true},FileEntry{"folder\\child.bin","",64,false}});
  f.bridge.command(@{@"type":@"clipboard-files-request",@"requestId":@"budget-check",@"generation":@1,@"directory":ns(path),@"budgetBytes":budget});
  NSString* expected=([budget isEqual:@0]||[budget isEqual:@63])?@"clipboard-too-large":@"clipboard-invalid";
  assert([f.eventsOf(@"clipboard-error").lastObject[@"code"] isEqual:expected]);
  assert(f.requests.empty()&&f.eventsOf(@"clipboard-files-ready").count==0);
  assert([[NSFileManager defaultManager] contentsOfDirectoryAtPath:ns(path) error:nil].count==0);clean(path);
 }
 // Exactly 8 GiB of metadata is accepted without allocating payload-sized RAM.
 const std::string boundary=temporary();Fixture exact;
 exact.remoteFiles({FileEntry{"folder","",0,true},FileEntry{"folder\\first.bin","",4*GiB,false},FileEntry{"folder\\second.bin","",4*GiB,false}});
 exact.bridge.command(@{@"type":@"clipboard-files-request",@"requestId":@"boundary",@"generation":@1,@"directory":ns(boundary),@"budgetBytes":@(8*GiB)});
 assert(exact.requests.size()==1&&exact.requests[0].cbRequested==65536);
 exact.bridge.command(@{@"type":@"clipboard-cancel",@"requestId":@"boundary"});clean(boundary);
 // Local offers are bounded by the full tree, even when each root folder is size zero.
 const std::string source=temporary();assert(mkdir((source+"/folder").c_str(),0700)==0);
 Fd sparse(open((source+"/folder/sparse.bin").c_str(),O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC,0600));assert(sparse.value>=0);
 assert(ftruncate(sparse.value,off_t(9*GiB))==0);Fixture local;
 const size_t formatsBefore=local.formats.size();
 local.bridge.command(@{@"type":@"clipboard-set",@"generation":@1,@"files":@[@{@"path":ns(source+"/folder"),@"name":@"folder"}]});
 assert(local.formats.size()==formatsBefore);
 assert([local.eventsOf(@"clipboard-error").lastObject[@"code"] isEqual:@"clipboard-too-large"]);
 assert(![local.eventsOf(@"clipboard-published").lastObject[@"success"] boolValue]);
 local.setText(@"small replacement",2);local.ack();assert([local.eventsOf(@"clipboard-published").lastObject[@"success"] boolValue]);
 clean(source);
}
void cancelledDownloads(){
 const uint8_t bytes[]={'a','b','c','d'};
 for(int mode=0;mode<3;++mode){
  const std::string path=temporary();Fixture f(mode!=1);f.remoteFiles({FileEntry{"file.txt","",4,false}});
  assert(f.bridge.command(@{@"type":@"clipboard-files-request",@"requestId":@"fixture",@"generation":@1,@"directory":ns(path)}));assert(f.requests.size()==1);const uint32_t stream=f.requests[0].streamId;
  if(mode==0)f.bridge.setLocked(true);
  else if(mode==1)f.remoteList(false); // An unlocked transfer cannot outlive the remote offer.
  else f.fileResponse(stream,bytes,5);
  f.fileResponse(stream,bytes,4);
  assert(readFile(path+"/file.txt").empty());assert(f.eventsOf(@"clipboard-files-ready").count==0);assert(f.eventsOf(@"clipboard-error").count>=1);clean(path);
 }
 const std::string path=temporary();Fixture f;f.remoteFiles({FileEntry{"file.txt","",4,false}});
 f.bridge.command(@{@"type":@"clipboard-files-request",@"requestId":@"stale",@"generation":@2,@"directory":ns(path)});assert(f.requests.empty());assert([f.eventsOf(@"clipboard-error").lastObject[@"code"] isEqual:@"clipboard-stale"]);clean(path);
}
}
int main(){@autoreleasepool{publication();textValidation();focusAfterLocalPrompt();copyIntent();localFiles();lockedLocalSnapshot();download();downloadAfterLeaving();cancelTransaction();transferBudgets();cancelledDownloads();std::cout<<"CLIPRDR in-memory bridge checks passed\n";}}
