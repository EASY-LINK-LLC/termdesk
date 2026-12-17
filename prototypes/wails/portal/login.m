#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

// This process has no Wails bindings, filesystem API or access to the
// application's persistent WebView data. Only the official page sees sign-in.
static BOOL allowed(NSURL *u) {
 return [u.scheme isEqual:@"https"] && !u.port && !u.user && !u.password &&
 ([u.host isEqual:@"sso.vmrack.net"] || [u.host isEqual:@"console.vmrack.net"]);
}
static void respond(NSDictionary *data) {
 NSData *json=[NSJSONSerialization dataWithJSONObject:data options:0 error:nil];
 if(!json || json.length>8*1024*1024)exit(1);
 fwrite(json.bytes,1,json.length,stdout);fputc('\n',stdout);fflush(stdout);
}
@interface Login : NSObject <NSWindowDelegate,WKNavigationDelegate,WKUIDelegate>
@property NSWindow *window;
@property WKWebView *web;
@property BOOL ready;
@end
@implementation Login
-(void)windowWillClose:(NSNotification*)notification {respond(@{@"cancel":@YES});exit(0);}
-(void)webView:(WKWebView*)web decidePolicyForNavigationAction:(WKNavigationAction*)action decisionHandler:(void(^)(WKNavigationActionPolicy))reply{
 reply(action.targetFrame && !action.shouldPerformDownload && allowed(action.request.URL)?WKNavigationActionPolicyAllow:WKNavigationActionPolicyCancel);
}
-(void)webView:(WKWebView*)web decidePolicyForNavigationResponse:(WKNavigationResponse*)response decisionHandler:(void(^)(WKNavigationResponsePolicy))reply{
 reply(response.canShowMIMEType&&allowed(response.response.URL)?WKNavigationResponsePolicyAllow:WKNavigationResponsePolicyCancel);
}
-(void)webView:(WKWebView*)web requestMediaCapturePermissionForOrigin:(WKSecurityOrigin*)origin initiatedByFrame:(WKFrameInfo*)frame type:(WKMediaCaptureType)type decisionHandler:(void(^)(WKPermissionDecision))reply{
 reply(WKPermissionDecisionDeny);
}
-(void)webView:(WKWebView*)web didFinishNavigation:(WKNavigation*)navigation{
 if(self.ready||!allowed(web.URL)||![web.URL.host isEqual:@"console.vmrack.net"])return;
 self.ready=YES;
 [self.window orderOut:nil];
 respond(@{@"ready":@YES});
}
-(void)webViewWebContentProcessDidTerminate:(WKWebView*)web {exit(1);}
-(void)webView:(WKWebView*)web didFailProvisionalNavigation:(WKNavigation*)nav withError:(NSError*)error{if(error.code!=NSURLErrorCancelled)exit(1);}
-(void)request:(NSDictionary*)q{
 if(!self.ready||!allowed(self.web.URL)||![self.web.URL.host isEqual:@"console.vmrack.net"])exit(1);
 NSString *body=@"if(location.origin!=='https://console.vmrack.net'||!q.path.startsWith('/v1/'))throw Error();const r=await fetch('https://api.vmrack.net'+q.path,{credentials:'include',redirect:'error',cache:'no-store',headers:{'Content-Type':'application/json','Accept-Language':'zh-CN'},method:q.method,body:q.body||undefined});return {status:r.status,body:await r.text()}";
 [self.web callAsyncJavaScript:body arguments:@{@"q":q} inFrame:nil inContentWorld:WKContentWorld.defaultClientWorld completionHandler:^(id result,NSError *error){
  if(error||![result isKindOfClass:NSDictionary.class])exit(1);
  respond(result);
 }];
}
-(void)start{
 WKWebViewConfiguration *config=[WKWebViewConfiguration new];
 config.websiteDataStore=WKWebsiteDataStore.nonPersistentDataStore;
 self.web=[[WKWebView alloc]initWithFrame:NSMakeRect(0,0,1000,740) configuration:config];
 self.web.navigationDelegate=self;self.web.UIDelegate=self;
 self.window=[[NSWindow alloc]initWithContentRect:self.web.frame styleMask:NSWindowStyleMaskTitled|NSWindowStyleMaskClosable|NSWindowStyleMaskResizable backing:NSBackingStoreBuffered defer:NO];
 self.window.title=@"VMRack 登录 · sso.vmrack.net";
 self.window.contentView=self.web;self.window.delegate=self;
 [self.window center];[self.window makeKeyAndOrderFront:nil];[NSApp activateIgnoringOtherApps:YES];
 [self.web loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"https://sso.vmrack.net/sign-in?redirect=https%3A%2F%2Fconsole.vmrack.net%2F"]]];
 dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{
  char *line=NULL;size_t cap=0;ssize_t len;
  while((len=getline(&line,&cap,stdin))>0)@autoreleasepool{
   if(len>1048576)exit(1);
   NSDictionary *q=[NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:line length:len] options:0 error:nil];
   dispatch_async(dispatch_get_main_queue(),^{[self request:q];});
  }
  exit(0);
 });
}
@end
int main(int argc,char **argv){
 @autoreleasepool{
 if(argc==2&&strcmp(argv[1],"--check")==0)return allowed([NSURL URLWithString:@"https://sso.vmrack.net/"])&&!allowed([NSURL URLWithString:@"https://sso.vmrack.net.invalid/"])?0:1;
 [NSApplication sharedApplication];
 [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
 Login *login=[Login new];[login start];[NSApp run];
 }
 return 0;
}
