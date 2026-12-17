#import <AppKit/AppKit.h>

// The native reader never exposes clipboard data through the webview.
char *tdClipboard(const char *action, const char *json) {
 @autoreleasepool {
  @try {
   NSPasteboard *board=NSPasteboard.generalPasteboard;
   NSInteger revision=board.changeCount;
   NSDictionary *request=[NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:json length:strlen(json)] options:0 error:nil];
   if (!request) return NULL;
   NSMutableDictionary *result=[NSMutableDictionary dictionaryWithObject:@(revision) forKey:@"revision"];
   if (!strcmp(action,"readClipboard")) {
    NSArray<NSURL*> *files=[board readObjectsForClasses:@[NSURL.class] options:@{NSPasteboardURLReadingFileURLsOnlyKey:@YES}];
    if (files.count>64) return NULL;
    if (files.count) {
     NSMutableArray *paths=[NSMutableArray array];
     for (NSURL *file in files) {
      if (!file.isFileURL || !file.path.isAbsolutePath) return NULL;
      [paths addObject:file.path];
     }
     result[@"paths"]=paths;
    } else {
     NSString *text=[board stringForType:NSPasteboardTypeString] ?: @"";
     if (text.length>4096) return NULL;
     result[@"text"]=text;
    }
    if (revision!=board.changeCount) return NULL;
   } else if (!strcmp(action,"writeClipboard")) {
    if (request[@"revision"] && [request[@"revision"] integerValue]!=revision) return NULL;
    NSMutableArray *items=[NSMutableArray array];
    if (request[@"text"]) [items addObject:request[@"text"]];
    else for (NSString *path in request[@"paths"]) [items addObject:[NSURL fileURLWithPath:path]];
    if (!items.count || items.count>64 || revision!=board.changeCount) return NULL;
    [board prepareForNewContentsWithOptions:NSPasteboardContentsCurrentHostOnly];
    if (![board writeObjects:items]) return NULL;
    result[@"revision"]=@(board.changeCount);
   }
   NSData *data=[NSJSONSerialization dataWithJSONObject:result options:0 error:nil];
   if (!data) return NULL;
   return strndup(data.bytes,data.length);
  } @catch (NSException *exception) { return NULL; }
 }
}
