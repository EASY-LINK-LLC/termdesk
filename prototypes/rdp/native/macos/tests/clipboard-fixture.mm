// Loopback-only CLIPRDR and Unicode fixture. No system clipboard is accessed.
#import <Foundation/Foundation.h>
#include <freerdp/freerdp.h>
#include <freerdp/peer.h>
#include <freerdp/crypto/certificate.h>
#include <freerdp/crypto/privatekey.h>
#include <freerdp/server/cliprdr.h>
#include <freerdp/server/disp.h>
#include <freerdp/channels/channels.h>
#include <freerdp/utils/cliprdr_utils.h>
#include <winpr/ntlm.h>
#include <winpr/synch.h>
#include <winpr/wlog.h>
#include <CommonCrypto/CommonDigest.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <unistd.h>
#include <fcntl.h>
#include <algorithm>
#include <chrono>
#include <mutex>
#include <string>
#include <vector>

namespace {
int eventsFd;
std::mutex eventsMutex;
std::recursive_mutex clipMutex;
CliprdrServerContext* clip = nullptr;
HANDLE vcm = nullptr;
bool clipStarted = false;
UINT32 localFilesFormat = 0, requestedFormat = 0, offerSequence = 0;
std::vector<BYTE> offeredText, offeredDescriptors, offeredFile;
std::vector<BYTE> receivedFile;
UINT64 expectedLocalSize = 0;
UINT32 streamId = 100;
NSString* remoteName = @"远端文件.bin";
void event(NSDictionary* fields) {
  @autoreleasepool {
    NSData* data=[NSJSONSerialization dataWithJSONObject:fields options:0 error:nil];
    if(!data)return;
    std::lock_guard<std::mutex> lock(eventsMutex);
    const BYTE* p=static_cast<const BYTE*>(data.bytes);size_t left=data.length;
    while(left){ssize_t n=write(eventsFd,p,left);if(n<=0)return;p+=n;left-=size_t(n);}write(eventsFd,"\n",1);
  }
}
NSString* digest(const std::vector<BYTE>& data) {
  BYTE hash[CC_SHA256_DIGEST_LENGTH];CC_SHA256(data.data(),(CC_LONG)data.size(),hash);
  NSMutableString* result=[NSMutableString string];for(BYTE n:hash)[result appendFormat:@"%02x",n];return result;
}
UINT formatResponse(CliprdrServerContext* c, const BYTE* bytes, UINT32 length, bool ok=true) {
  CLIPRDR_FORMAT_DATA_RESPONSE response={};response.common.msgType=CB_FORMAT_DATA_RESPONSE;
  response.common.msgFlags=ok?CB_RESPONSE_OK:CB_RESPONSE_FAIL;response.common.dataLen=length;
  response.requestedFormatData=bytes;return c->ServerFormatDataResponse(c,&response);
}
UINT announce(UINT32 format, char* name=nullptr) {
  ++offerSequence;
  CLIPRDR_FORMAT f={format,name};CLIPRDR_FORMAT_LIST list={};list.common.msgType=CB_FORMAT_LIST;
  list.numFormats=1;list.formats=&f;return clip->ServerFormatList(clip,&list);
}
UINT requestRange() {
  CLIPRDR_FILE_CONTENTS_REQUEST request={};request.common.msgType=CB_FILECONTENTS_REQUEST;
  request.streamId=++streamId;request.listIndex=0;request.dwFlags=FILECONTENTS_RANGE;
  request.nPositionLow=(UINT32)receivedFile.size();request.nPositionHigh=0;
  request.cbRequested=(UINT32)std::min<UINT64>(1024*1024,expectedLocalSize-receivedFile.size());
  return clip->ServerFileContentsRequest(clip,&request);
}
UINT clientFormats(CliprdrServerContext* c,const CLIPRDR_FORMAT_LIST* list) {
  std::lock_guard<std::recursive_mutex> lock(clipMutex);localFilesFormat=0;bool text=false;
  if(list->numFormats>1024)return ERROR_INVALID_DATA;
  for(UINT32 n=0;n<list->numFormats;n++){
    const auto& f=list->formats[n];if(f.formatId==CF_UNICODETEXT)text=true;
    if(f.formatName&&!strcmp(f.formatName,"FileGroupDescriptorW"))localFilesFormat=f.formatId;
  }
  CLIPRDR_FORMAT_LIST_RESPONSE response={};response.common.msgType=CB_FORMAT_LIST_RESPONSE;response.common.msgFlags=CB_RESPONSE_OK;
  UINT result=c->ServerFormatListResponse(c,&response);
  event(@{@"type":@"local-offer",@"text":@(text),@"files":@(localFilesFormat!=0)});return result;
}
UINT clientFormatAck(CliprdrServerContext*,const CLIPRDR_FORMAT_LIST_RESPONSE* response) {
  std::lock_guard<std::recursive_mutex> lock(clipMutex);
  event(@{@"type":@"remote-offer-acked",@"seq":@(offerSequence),@"success":@((response->common.msgFlags&CB_RESPONSE_OK)!=0)});
  return CHANNEL_RC_OK;
}
UINT clientDataRequest(CliprdrServerContext* c,const CLIPRDR_FORMAT_DATA_REQUEST* request) {
  std::lock_guard<std::recursive_mutex> lock(clipMutex);
  if(request->requestedFormatId==CF_UNICODETEXT&&!offeredText.empty())return formatResponse(c,offeredText.data(),(UINT32)offeredText.size());
  if(request->requestedFormatId==0xc001&&!offeredDescriptors.empty())return formatResponse(c,offeredDescriptors.data(),(UINT32)offeredDescriptors.size());
  return formatResponse(c,nullptr,0,false);
}
UINT clientDataResponse(CliprdrServerContext*,const CLIPRDR_FORMAT_DATA_RESPONSE* response) {
  std::lock_guard<std::recursive_mutex> lock(clipMutex);
  if(!(response->common.msgFlags&CB_RESPONSE_OK))return ERROR_INVALID_DATA;
  if(requestedFormat==CF_UNICODETEXT){
    if(response->common.dataLen>32768||response->common.dataLen%2)return ERROR_INVALID_DATA;
    size_t count=response->common.dataLen/2;const unichar* units=(const unichar*)response->requestedFormatData;
    if(count&&units[count-1]==0)count--;
    NSString* text=[[NSString alloc]initWithCharacters:units length:count];
    event(@{@"type":@"local-text",@"text":text?:@""});return CHANNEL_RC_OK;
  }
  FILEDESCRIPTORW* descriptors=nullptr;UINT32 count=0;
  if(cliprdr_parse_file_list(response->requestedFormatData,response->common.dataLen,&descriptors,&count)!=CHANNEL_RC_OK||count!=1){free(descriptors);return ERROR_INVALID_DATA;}
  const auto& f=descriptors[0];expectedLocalSize=((UINT64)f.nFileSizeHigh<<32)|f.nFileSizeLow;
  if(expectedLocalSize>16*1024*1024){free(descriptors);return ERROR_INVALID_DATA;}
  size_t nameLength=0;while(nameLength<260&&f.cFileName[nameLength])nameLength++;
  NSString* name=[[NSString alloc]initWithCharacters:(const unichar*)f.cFileName length:nameLength];
  event(@{@"type":@"local-file-descriptor",@"name":name?:@"",@"size":@(expectedLocalSize)});
  free(descriptors);receivedFile.clear();return requestRange();
}
UINT clientFileRequest(CliprdrServerContext* c,const CLIPRDR_FILE_CONTENTS_REQUEST* request) {
  std::lock_guard<std::recursive_mutex> lock(clipMutex);
  CLIPRDR_FILE_CONTENTS_RESPONSE response={};response.common.msgType=CB_FILECONTENTS_RESPONSE;
  response.common.msgFlags=CB_RESPONSE_OK;response.streamId=request->streamId;
  UINT64 offset=((UINT64)request->nPositionHigh<<32)|request->nPositionLow;
  BYTE sizeBytes[8];UINT64 size=offeredFile.size();for(int n=0;n<8;n++)sizeBytes[n]=(BYTE)(size>>(n*8));
  if(request->listIndex!=0||request->cbRequested>65536){response.common.msgFlags=CB_RESPONSE_FAIL;}
  else if(request->dwFlags==FILECONTENTS_SIZE){response.cbRequested=8;response.requestedData=sizeBytes;}
  else if(request->dwFlags==FILECONTENTS_RANGE&&offset<=offeredFile.size()){
    response.cbRequested=(UINT32)std::min<UINT64>(request->cbRequested,offeredFile.size()-offset);
    response.requestedData=offeredFile.data()+offset;
  }else response.common.msgFlags=CB_RESPONSE_FAIL;
  event(@{@"type":@"remote-file-request",@"offset":@(offset),@"requested":@(request->cbRequested),@"sent":@(response.cbRequested)});
  return c->ServerFileContentsResponse(c,&response);
}
UINT clientFileResponse(CliprdrServerContext*,const CLIPRDR_FILE_CONTENTS_RESPONSE* response) {
  std::lock_guard<std::recursive_mutex> lock(clipMutex);
  if(!(response->common.msgFlags&CB_RESPONSE_OK)||response->streamId!=streamId||response->cbRequested==0||response->cbRequested>1024*1024||receivedFile.size()+response->cbRequested>expectedLocalSize)return ERROR_INVALID_DATA;
  event(@{@"type":@"local-file-chunk",@"count":@(response->cbRequested)});
  receivedFile.insert(receivedFile.end(),response->requestedData,response->requestedData+response->cbRequested);
  if(receivedFile.size()<expectedLocalSize)return requestRange();
  event(@{@"type":@"local-file-received",@"size":@(receivedFile.size()),@"sha256":digest(receivedFile)});return CHANNEL_RC_OK;
}
BOOL postConnect(freerdp_peer* peer) {
  const auto* settings = peer->context->settings;
  event(@{@"type":@"authenticated", @"width":@(freerdp_settings_get_uint32(settings, FreeRDP_DesktopWidth)),
          @"height":@(freerdp_settings_get_uint32(settings, FreeRDP_DesktopHeight)),
          @"desktopScale":@(freerdp_settings_get_uint32(settings, FreeRDP_DesktopScaleFactor)),
          @"deviceScale":@(freerdp_settings_get_uint32(settings, FreeRDP_DeviceScaleFactor))});
  size_t channelCount=0;char** names=WTSGetAcceptedChannelNames(peer,&channelCount);NSMutableArray* channels=[NSMutableArray array];for(size_t n=0;n<channelCount;n++)if(names[n])[channels addObject:[NSString stringWithUTF8String:names[n]]];free(names);event(@{@"type":@"accepted-channels",@"names":channels});
  clip=cliprdr_server_context_new(vcm);if(!clip)return FALSE;
  clip->rdpcontext=peer->context;clip->useLongFormatNames=TRUE;clip->streamFileClipEnabled=TRUE;
  clip->fileClipNoFilePaths=TRUE;clip->canLockClipData=TRUE;clip->hasHugeFileSupport=TRUE;
  clip->ClientFormatList=clientFormats;clip->ClientFormatListResponse=clientFormatAck;clip->ClientFormatDataRequest=clientDataRequest;
  clip->ClientFormatDataResponse=clientDataResponse;clip->ClientFileContentsRequest=clientFileRequest;
  clip->ClientFileContentsResponse=clientFileResponse;
  UINT result=clip->Start(clip);clipStarted=result==CHANNEL_RC_OK;
  event(@{@"type":@"clipboard-started",@"code":@(result)});return clipStarted;
}
BOOL activate(freerdp_peer*){event(@{@"type":@"activated"});return TRUE;}
BOOL unicode(rdpInput*,UINT16 flags,UINT16 unit){event(@{@"type":@"unicode",@"flags":@(flags),@"unit":@(unit)});return TRUE;}
BOOL keyboard(rdpInput*,UINT16 flags,UINT8 code){event(@{@"type":@"keyboard",@"flags":@(flags),@"code":@(code)});return TRUE;}
BOOL synchronize(rdpInput*,UINT32){return TRUE;}
void command(freerdp_peer* peer, NSDictionary* value) {
  if ([value[@"type"] isEqual:@"apply-layout"]) {
    auto* settings=peer->context->settings;
    if (freerdp_settings_set_uint32(settings,FreeRDP_DesktopWidth,[value[@"width"] unsignedIntValue]) &&
        freerdp_settings_set_uint32(settings,FreeRDP_DesktopHeight,[value[@"height"] unsignedIntValue]))
      (void)peer->context->update->DesktopResize(peer->context);
    return;
  }
  std::lock_guard<std::recursive_mutex> lock(clipMutex);if(!clipStarted)return;
  NSString* type=value[@"type"];
  if([type isEqual:@"offer-text"]){
    NSString* text=value[@"text"];if(![text isKindOfClass:NSString.class]||text.length>4096)return;
    offeredText.assign((text.length+1)*2,0);[text getCharacters:(unichar*)offeredText.data() range:NSMakeRange(0,text.length)];
    announce(CF_UNICODETEXT);event(@{@"type":@"remote-text-offered"});
  }else if([type isEqual:@"offer-file"]){
    offeredFile.resize(180013);for(size_t n=0;n<offeredFile.size();n++)offeredFile[n]=(BYTE)((n*31+17)%251);
    FILEDESCRIPTORW descriptor={};descriptor.dwFlags=FD_ATTRIBUTES|FD_FILESIZE|FD_UNICODE;
    descriptor.dwFileAttributes=FILE_ATTRIBUTE_NORMAL;descriptor.nFileSizeLow=(UINT32)offeredFile.size();
    [remoteName getCharacters:(unichar*)descriptor.cFileName range:NSMakeRange(0,remoteName.length)];
    BYTE* bytes=nullptr;UINT32 length=0;
    if(cliprdr_serialize_file_list_ex(CB_STREAM_FILECLIP_ENABLED|CB_HUGE_FILE_SUPPORT_ENABLED,&descriptor,1,&bytes,&length)!=CHANNEL_RC_OK)return;
    offeredDescriptors.assign(bytes,bytes+length);free(bytes);
    announce(0xc001,(char*)"FileGroupDescriptorW");event(@{@"type":@"remote-file-offered",@"name":remoteName,@"size":@(offeredFile.size())});
  }else if([type isEqual:@"request-local"]){
    requestedFormat=localFilesFormat?localFilesFormat:CF_UNICODETEXT;
    CLIPRDR_FORMAT_DATA_REQUEST request={};request.common.msgType=CB_FORMAT_DATA_REQUEST;request.requestedFormatId=requestedFormat;
    clip->ServerFormatDataRequest(clip,&request);
  }
}
}

int main(int argc,char** argv) {
 @autoreleasepool {
  if(argc!=2)return 2;
  eventsFd=dup(STDOUT_FILENO);dup2(STDERR_FILENO,STDOUT_FILENO);
  WLog_SetLogLevel(WLog_GetRoot(),WLOG_ERROR);
  if(!WTSRegisterWtsApiFunctionTable(FreeRDP_InitWtsApi()))return 15;
  NSDictionary* config=[NSJSONSerialization JSONObjectWithData:[NSData dataWithContentsOfFile:[NSString stringWithUTF8String:argv[1]]] options:0 error:nil];
  if(![config isKindOfClass:NSDictionary.class])return 3;
  NSString* password=config[@"password"];BYTE hash[16];if(!NTOWFv1A(password.UTF8String,(UINT32)strlen(password.UTF8String),hash))return 4;
  NSMutableString* sam=[NSMutableString stringWithString:@"fixture:fixture::"];for(BYTE n:hash)[sam appendFormat:@"%02x",n];[sam appendString:@":\n"];
  NSString* samPath=[config[@"directory"] stringByAppendingPathComponent:@"sam"];
  int samFd=open(samPath.UTF8String,O_CREAT|O_EXCL|O_WRONLY,0600);if(samFd<0)return 5;
  NSData* samBytes=[sam dataUsingEncoding:NSUTF8StringEncoding];if(write(samFd,samBytes.bytes,samBytes.length)!=(ssize_t)samBytes.length)return 6;close(samFd);
  int listener=socket(AF_INET,SOCK_STREAM,0);sockaddr_in address={};address.sin_len=sizeof(address);address.sin_family=AF_INET;address.sin_addr.s_addr=htonl(INADDR_LOOPBACK);
  if(bind(listener,(sockaddr*)&address,sizeof(address))||listen(listener,1))return 7;
  socklen_t length=sizeof(address);getsockname(listener,(sockaddr*)&address,&length);event(@{@"type":@"listening",@"port":@(ntohs(address.sin_port))});
  int socket=accept(listener,nullptr,nullptr);close(listener);if(socket<0)return 8;
  auto* peer=freerdp_peer_new(socket);if(!peer)return 9;peer->ContextSize=sizeof(rdpContext);if(!freerdp_peer_context_new(peer))return 10;
  vcm=WTSOpenServerA((LPSTR)peer->context);if(!vcm||vcm==INVALID_HANDLE_VALUE)return 11;
  auto* s=peer->context->settings;auto* key=freerdp_key_new_from_file_enc([config[@"key"] UTF8String],nullptr);auto* cert=freerdp_certificate_new_from_file([config[@"cert"] UTF8String]);if(!key||!cert)return 12;
  bool ok=freerdp_settings_set_pointer_len(s,FreeRDP_RdpServerRsaKey,key,1)&&freerdp_settings_set_pointer_len(s,FreeRDP_RdpServerCertificate,cert,1)&&freerdp_settings_set_string(s,FreeRDP_NtlmSamFile,samPath.UTF8String)&&freerdp_settings_set_bool(s,FreeRDP_RdpSecurity,FALSE)&&freerdp_settings_set_bool(s,FreeRDP_TlsSecurity,TRUE)&&freerdp_settings_set_bool(s,FreeRDP_NlaSecurity,TRUE)&&freerdp_settings_set_bool(s,FreeRDP_ExtSecurity,FALSE)&&freerdp_settings_set_uint32(s,FreeRDP_ColorDepth,32)&&freerdp_settings_set_uint32(s,FreeRDP_DesktopWidth,320)&&freerdp_settings_set_uint32(s,FreeRDP_DesktopHeight,240);
  if(!ok)return 13;
  peer->PostConnect=postConnect;peer->Activate=activate;peer->context->input->UnicodeKeyboardEvent=unicode;peer->context->input->KeyboardEvent=keyboard;peer->context->input->SynchronizeEvent=synchronize;
  if(!peer->Initialize(peer))return 14;
  const auto until=std::chrono::steady_clock::now()+std::chrono::seconds(45);
  fcntl(STDIN_FILENO,F_SETFL,fcntl(STDIN_FILENO,F_GETFL)|O_NONBLOCK);std::string commands;
  DispServerContext* display=nullptr;
  while(std::chrono::steady_clock::now()<until){
    char input[4096];ssize_t n=read(STDIN_FILENO,input,sizeof(input));if(n>0){commands.append(input,size_t(n));if(commands.size()>65536)break;
      for(size_t end;(end=commands.find('\n'))!=std::string::npos;){NSData* data=[NSData dataWithBytes:commands.data() length:end];id value=[NSJSONSerialization JSONObjectWithData:data options:0 error:nil];commands.erase(0,end+1);if([value isKindOfClass:NSDictionary.class])command(peer,value);}}
    HANDLE events[MAXIMUM_WAIT_OBJECTS]={};DWORD count=peer->GetEventHandles(peer,events,MAXIMUM_WAIT_OBJECTS-1);if(!count)break;
    events[count++]=WTSVirtualChannelManagerGetEventHandle(vcm);
    if(WaitForMultipleObjects(count,events,FALSE,5)==WAIT_FAILED||!peer->CheckFileDescriptor(peer)||!WTSVirtualChannelManagerCheckFileDescriptorEx(vcm,peer->activated))break;
    if (!display && WTSVirtualChannelManagerGetDrdynvcState(vcm)==DRDYNVC_STATE_READY) {
      display=disp_server_context_new(vcm);
      if (!display) break;
      display->MaxNumMonitors=1;
      display->MaxMonitorAreaFactorA=3840;
      display->MaxMonitorAreaFactorB=2160;
      display->DispMonitorLayout=[](DispServerContext*, const DISPLAY_CONTROL_MONITOR_LAYOUT_PDU* pdu)->UINT {
        if (pdu->NumMonitors!=1) return ERROR_INVALID_DATA;
        const auto& monitor=pdu->Monitors[0];
        event(@{@"type":@"display-layout",@"width":@(monitor.Width),@"height":@(monitor.Height),
                @"desktopScale":@(monitor.DesktopScaleFactor), @"deviceScale":@(monitor.DeviceScaleFactor)});
        return CHANNEL_RC_OK;
      };
      WTSVirtualChannelManagerSetDVCCreationCallback(vcm, [](void* context, UINT32, INT32 status)->BOOL {
        auto* channel=static_cast<DispServerContext*>(context);
        return status>=0 && channel->DisplayControlCaps(channel)==CHANNEL_RC_OK;
      },display);
      if (display->Open(display)!=CHANNEL_RC_OK) break;
    }
  }
  if (display) { (void)display->Close(display); disp_server_context_free(display); }
  if(clip){if(clipStarted)clip->Stop(clip);cliprdr_server_context_free(clip);clip=nullptr;}
  peer->Disconnect(peer);WTSCloseServer(vcm);freerdp_peer_context_free(peer);freerdp_peer_free(peer);close(eventsFd);return 0;
 }
}
