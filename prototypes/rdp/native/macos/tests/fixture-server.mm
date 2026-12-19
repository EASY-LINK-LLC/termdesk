// Loopback-only synthetic protocol fixture. Never connects to a real host.
#import <Foundation/Foundation.h>
#include <freerdp/freerdp.h>
#include <freerdp/peer.h>
#include <freerdp/channels/wtsvc.h>
#include <freerdp/crypto/certificate.h>
#include <freerdp/crypto/privatekey.h>
#include <winpr/ntlm.h>
#include <winpr/synch.h>
#include <winpr/wlog.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <unistd.h>
#include <fcntl.h>
#include <cstdio>
#include <vector>
#include <string>
#include <algorithm>
#include <chrono>

static int eventsFd;
static void event(NSDictionary* value) {
  NSData* json=[NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
  if(json){ write(eventsFd,json.bytes,json.length); write(eventsFd,"\n",1); }
}
// Optional test driver for the same static channel negotiated with Windows.
static psPeerReceiveChannelData previousReceiver;
static BOOL receiveFiles(freerdp_peer* peer, UINT16 id, const BYTE* data, size_t size, UINT32 flags, size_t total) {
  const bool pub = id == WTSChannelGetId(peer,"TDPUB");
  const bool login = id == WTSChannelGetId(peer,"TDSIGN");
  if (!pub && !login && id != WTSChannelGetId(peer,"TDFILES"))
    return previousReceiver ? previousReceiver(peer,id,data,size,flags,total) : TRUE;
  static std::vector<BYTE> channels[3];
  auto& packet = channels[login ? 2 : pub ? 1 : 0];
  if (flags & CHANNEL_FLAG_FIRST) packet.clear();
  if (total > 64000 || packet.size() + size > total) return FALSE;
  packet.insert(packet.end(),data,data+size);
  if ((flags & CHANNEL_FLAG_LAST) && total == packet.size()) {
    NSString* text=[[NSString alloc] initWithBytes:packet.data() length:total encoding:NSUTF16LittleEndianStringEncoding];
    if (!text) return FALSE;
    event(@{@"type":login ? @"login-response" : pub ? @"public-key-response" : @"file-request",@"packet":[text stringByTrimmingCharactersInSet:NSCharacterSet.newlineCharacterSet]});
  }
  return TRUE;
}
static BOOL postConnect(freerdp_peer*) { event(@{@"type":@"authenticated"}); return TRUE; }
static BOOL activate(freerdp_peer* p) {
  std::vector<uint8_t> pixels(32*24*4);
  for(size_t n=0;n<pixels.size();n+=4){pixels[n]=99;pixels[n+1]=66;pixels[n+2]=33;pixels[n+3]=255;}
  BITMAP_DATA b={}; b.destLeft=3;b.destTop=4;b.destRight=34;b.destBottom=27;
  b.width=32;b.height=24;b.bitsPerPixel=32;b.bitmapLength=uint32_t(pixels.size());
  b.bitmapDataStream=pixels.data();b.compressed=FALSE;
  BITMAP_UPDATE u={};u.number=1;u.rectangles=&b;u.skipCompression=TRUE;
  BOOL ok=p->context->update->BitmapUpdate(p->context,&u);
  event(@{@"type":@"bitmap-sent",@"ok":@(ok)});return ok;
}
static BOOL unicode(rdpInput*, UINT16 flags, UINT16 unit) {
  event(@{@"type":@"unicode", @"flags":@(flags), @"unit":@(unit)}); return TRUE;
}
static BOOL keyboard(rdpInput*,UINT16 flags,UINT8 code) {
  event(@{@"type":@"key",@"flags":@(flags),@"code":@(code)});return TRUE;
}
static BOOL pointer(rdpInput*,UINT16 flags,UINT16 x,UINT16 y) {
  event(@{@"type":@"pointer",@"flags":@(flags),@"x":@(x),@"y":@(y)});return TRUE;
}
static BOOL synchronize(rdpInput*,UINT32){return TRUE;}

static BOOL updateFixture(freerdp_peer* peer, NSDictionary* command) {
  const uint32_t seq=[command[@"seq"] unsignedIntValue];
  const uint32_t width=freerdp_settings_get_uint32(peer->context->settings,FreeRDP_DesktopWidth);
  const uint32_t height=freerdp_settings_get_uint32(peer->context->settings,FreeRDP_DesktopHeight);
  if(width<16||height<16)return FALSE;
  const uint32_t x=(seq*17)%(width-15),y=(seq*11)%(height-15);
  const uint8_t red=uint8_t(seq),green=uint8_t(seq>>8),blue=173;
  std::vector<uint8_t> pixels(16*16*4);
  for(size_t n=0;n<pixels.size();n+=4){pixels[n]=blue;pixels[n+1]=green;pixels[n+2]=red;pixels[n+3]=255;}
  BITMAP_DATA b={};b.destLeft=x;b.destTop=y;b.destRight=x+15;b.destBottom=y+15;
  b.width=16;b.height=16;b.bitsPerPixel=32;b.bitmapLength=uint32_t(pixels.size());
  b.bitmapDataStream=pixels.data();b.compressed=FALSE;
  BITMAP_UPDATE u={};u.number=1;u.rectangles=&b;u.skipCompression=TRUE;
  const auto sentNs=std::chrono::duration_cast<std::chrono::nanoseconds>(
    std::chrono::steady_clock::now().time_since_epoch()).count();
  const BOOL ok=peer->context->update->BitmapUpdate(peer->context,&u);
  event(@{@"type":@"update-sent",@"seq":@(seq),@"sentNs":[NSString stringWithFormat:@"%lld",(long long)sentNs],
    @"rect":@{@"x":@(x),@"y":@(y),@"width":@16,@"height":@16},
    @"red":@(red),@"green":@(green),@"blue":@(blue),@"ok":@(ok)});
  return ok;
}

int main(int argc,char** argv) {
 @autoreleasepool {
  if(argc!=2)return 2;
  eventsFd=dup(STDOUT_FILENO);dup2(STDERR_FILENO,STDOUT_FILENO);
  WLog_SetLogLevel(WLog_GetRoot(),WLOG_ERROR);
  NSDictionary* config=[NSJSONSerialization JSONObjectWithData:[NSData dataWithContentsOfFile:
    [NSString stringWithUTF8String:argv[1]]] options:0 error:nil];
  if(![config isKindOfClass:NSDictionary.class])return 3;
  NSString* password=config[@"password"];
  BYTE hash[16];if(!NTOWFv1A(password.UTF8String,(UINT32)strlen(password.UTF8String),hash))return 4;
  NSMutableString* sam=[NSMutableString stringWithString:@"fixture:fixture::"];
  for(BYTE h:hash)[sam appendFormat:@"%02x",h];[sam appendString:@":\n"];
  NSString* samPath=[config[@"directory"] stringByAppendingPathComponent:@"sam"];
  const int samFd=open(samPath.UTF8String,O_CREAT|O_EXCL|O_WRONLY,0600);
  if(samFd<0)return 5;NSData* samBytes=[sam dataUsingEncoding:NSUTF8StringEncoding];
  if(write(samFd,samBytes.bytes,samBytes.length)!=(ssize_t)samBytes.length)return 6;close(samFd);
  int listener=socket(AF_INET,SOCK_STREAM,0);sockaddr_in address={};address.sin_len=sizeof(address);
  address.sin_family=AF_INET;address.sin_addr.s_addr=htonl(INADDR_LOOPBACK);address.sin_port=0;
  if(bind(listener,(sockaddr*)&address,sizeof(address))||listen(listener,1))return 7;
  socklen_t addressLen=sizeof(address);getsockname(listener,(sockaddr*)&address,&addressLen);
  event(@{@"type":@"listening",@"port":@(ntohs(address.sin_port))});
  const int socket=accept(listener,nullptr,nullptr);close(listener);if(socket<0)return 8;
  auto* peer=freerdp_peer_new(socket);if(!peer)return 9;peer->ContextSize=sizeof(rdpContext);
  if(!freerdp_peer_context_new(peer))return 10;
  auto* s=peer->context->settings;
  auto* key=freerdp_key_new_from_file_enc([config[@"key"] UTF8String],nullptr);
  auto* cert=freerdp_certificate_new_from_file([config[@"cert"] UTF8String]);
  if(!key||!cert)return 11;
  bool ok=freerdp_settings_set_pointer_len(s,FreeRDP_RdpServerRsaKey,key,1)&&
    freerdp_settings_set_pointer_len(s,FreeRDP_RdpServerCertificate,cert,1)&&
    freerdp_settings_set_string(s,FreeRDP_NtlmSamFile,samPath.UTF8String)&&
    freerdp_settings_set_bool(s,FreeRDP_RdpSecurity,FALSE)&&
    freerdp_settings_set_bool(s,FreeRDP_TlsSecurity,TRUE)&&
    freerdp_settings_set_bool(s,FreeRDP_NlaSecurity,TRUE)&&
    freerdp_settings_set_bool(s,FreeRDP_ExtSecurity,FALSE)&&
    freerdp_settings_set_uint32(s,FreeRDP_ColorDepth,32)&&
    freerdp_settings_set_uint32(s,FreeRDP_DesktopWidth,320)&&
    freerdp_settings_set_uint32(s,FreeRDP_DesktopHeight,240);
  if(!ok)return 12;
  peer->PostConnect=postConnect;peer->Activate=activate;
  peer->context->input->UnicodeKeyboardEvent=unicode;peer->context->input->KeyboardEvent=keyboard;peer->context->input->MouseEvent=pointer;
  peer->context->input->SynchronizeEvent=synchronize;
  if(!peer->Initialize(peer))return 13;
  if ([config[@"files"] boolValue]) { previousReceiver=peer->ReceiveChannelData; peer->ReceiveChannelData=receiveFiles; }
  const int timeout=std::clamp(config[@"timeoutSeconds"]?[config[@"timeoutSeconds"] intValue]:15,1,90);
  const auto until=std::chrono::steady_clock::now()+std::chrono::seconds(timeout);
  fcntl(STDIN_FILENO,F_SETFL,fcntl(STDIN_FILENO,F_GETFL)|O_NONBLOCK);
  std::string commands;
  while(std::chrono::steady_clock::now()<until){
    char input[4096];ssize_t length=read(STDIN_FILENO,input,sizeof(input));
    if(length>0){
      commands.append(input,size_t(length));
      if(commands.size()>65536)break;
      for(size_t newline;(newline=commands.find('\n'))!=std::string::npos;){
        NSData* bytes=[NSData dataWithBytes:commands.data() length:newline];
        id command=[NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil];
        commands.erase(0,newline+1);
        if ([config[@"files"] boolValue] && [command[@"type"] isEqual:@"login-request"]) {
          NSData* packet=[command[@"packet"] dataUsingEncoding:NSUTF16LittleEndianStringEncoding];
          if (!peer->SendChannelData(peer,WTSChannelGetId(peer,"TDSIGN"),(const BYTE*)packet.bytes,packet.length)) return 14;
        }
        if ([config[@"files"] boolValue] && [command[@"type"] isEqual:@"public-key-request"]) {
          NSData* packet=[command[@"packet"] dataUsingEncoding:NSUTF16LittleEndianStringEncoding];
          if (!peer->SendChannelData(peer,WTSChannelGetId(peer,"TDPUB"),(const BYTE*)packet.bytes,packet.length)) return 14;
        }
        if ([config[@"files"] boolValue] && [command[@"type"] isEqual:@"file-response"]) {
          NSData* packet=[command[@"packet"] dataUsingEncoding:NSUTF16LittleEndianStringEncoding];
          if (!peer->SendChannelData(peer,WTSChannelGetId(peer,"TDFILES"),(const BYTE*)packet.bytes,packet.length)) return 14;
        }
        if([command isKindOfClass:NSDictionary.class]&&[command[@"type"] isEqual:@"rtt"]){
          auto* detector=peer->context->autodetect;
          const BOOL sent=detector->RTTMeasureRequest(detector,RDP_TRANSPORT_TCP,1);
          event(@{@"type":@"rtt-sent",@"ok":@(sent)});
        }
        if([command isKindOfClass:NSDictionary.class]&&[command[@"type"] isEqual:@"update"]&&
          [command[@"seq"] isKindOfClass:NSNumber.class]){
          if(!updateFixture(peer,command))break;
        }
      }
    }
    HANDLE events[MAXIMUM_WAIT_OBJECTS]={};
    DWORD n=peer->GetEventHandles(peer,events,MAXIMUM_WAIT_OBJECTS);
    if(!n||WaitForMultipleObjects(n,events,FALSE,5)==WAIT_FAILED||!peer->CheckFileDescriptor(peer))break;
  }
  peer->Disconnect(peer);freerdp_peer_context_free(peer);freerdp_peer_free(peer);
  close(eventsFd);return 0;
 }
}
