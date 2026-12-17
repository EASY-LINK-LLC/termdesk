#import <AppKit/AppKit.h>
extern int tdPromise(char *, int, char *);
extern void tdDragEnd(char *, int);

// File promise destinations come from AppKit, never from the WebView.
@interface TDFileProvider : NSFilePromiseProvider
@end
@implementation TDFileProvider
-(NSArray*)writableTypesForPasteboard:(NSPasteboard*)board {
 return [[super writableTypesForPasteboard:board] arrayByAddingObject:NSPasteboardTypeString];
}
-(id)pasteboardPropertyListForType:(NSString*)type {
 if ([type isEqualToString:NSPasteboardTypeString])
   return [@"termdesk-drag:" stringByAppendingString:self.userInfo[@"token"]];
 return [super pasteboardPropertyListForType:type];
}
@end

@interface TDFinderSource : NSObject<NSFilePromiseProviderDelegate,NSDraggingSource>
@property(copy) NSString *token;
@property(retain) NSOperationQueue *queue;
@property(retain) NSArray *providers;
@end
@implementation TDFinderSource
-(NSOperationQueue*)operationQueueForFilePromiseProvider:(NSFilePromiseProvider*)p{return self.queue;}
-(NSString*)filePromiseProvider:(NSFilePromiseProvider*)p fileNameForType:(NSString*)type{return p.userInfo[@"name"];}
-(void)filePromiseProvider:(NSFilePromiseProvider*)p writePromiseToURL:(NSURL*)url completionHandler:(void (^)(NSError*))done{
 BOOL ok=url.isFileURL&&url.path.isAbsolutePath&&tdPromise((char*)self.token.UTF8String,[p.userInfo[@"index"] intValue],(char*)url.path.UTF8String);
 done(ok?nil:[NSError errorWithDomain:NSCocoaErrorDomain code:NSFileWriteUnknownError userInfo:nil]);
}
-(NSDragOperation)draggingSession:(NSDraggingSession*)session sourceOperationMaskForDraggingContext:(NSDraggingContext)context{return NSDragOperationCopy;}
-(void)draggingSession:(NSDraggingSession*)session endedAtPoint:(NSPoint)p operation:(NSDragOperation)op{
 tdDragEnd((char*)self.token.UTF8String,op==NSDragOperationNone);
 // Finder may request a promise after the drag-end event.
 dispatch_after(dispatch_time(DISPATCH_TIME_NOW,60LL*NSEC_PER_SEC),dispatch_get_main_queue(),^{self.providers=nil;[self release];});
}
-(void)dealloc{[_token release];[_providers release];[_queue release];[super dealloc];}
@end

void tdStartDrag(void *handle,char *payload){
 NSString *json=[[NSString alloc] initWithUTF8String:payload];
 dispatch_async(dispatch_get_main_queue(),^{
  NSDictionary *request=[NSJSONSerialization JSONObjectWithData:[json dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
  TDFinderSource *src=[[TDFinderSource alloc] init];
  src.token=request[@"token"];
  src.queue=[[[NSOperationQueue alloc] init] autorelease];
  src.queue.maxConcurrentOperationCount=2;
  NSWindow *window=nil;
  for(NSWindow *w in NSApp.windows)if((void*)w==handle){window=w;break;}
  NSView *view=window.contentView;
  if(view&&window.isKeyWindow&&([NSEvent pressedMouseButtons]&1)){
   NSPoint loc=window.mouseLocationOutsideOfEventStream, point=[view convertPoint:loc fromView:nil];
   NSMutableArray *items=[NSMutableArray array],*providers=[NSMutableArray array];
   for(NSDictionary *entry in request[@"items"]){
    BOOL folder=[entry[@"kind"] isEqual:@"directory"];
    TDFileProvider *provider=[[[TDFileProvider alloc] initWithFileType:folder?@"public.folder":@"public.data" delegate:src] autorelease];
    provider.userInfo=@{@"token":src.token,@"name":entry[@"name"],@"index":@(items.count)};
    [providers addObject:provider];
    NSDraggingItem *item=[[[NSDraggingItem alloc] initWithPasteboardWriter:provider] autorelease];
    [item setDraggingFrame:NSMakeRect(point.x-16,point.y-16,32,32) contents:[NSImage imageNamed:folder?NSImageNameFolder:NSImageNameMultipleDocuments]];
    [items addObject:item];
   }
   src.providers=providers;
   NSEvent *e=[NSEvent mouseEventWithType:NSEventTypeLeftMouseDragged location:loc modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber context:nil eventNumber:0 clickCount:1 pressure:1.0];
   @try{if([view beginDraggingSessionWithItems:items event:e source:src])return;}@catch(NSException *exception){}
  }
  tdDragEnd((char*)src.token.UTF8String,1);
  [src release];
 });
 [json release];
}
