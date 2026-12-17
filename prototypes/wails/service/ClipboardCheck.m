#import <AppKit/AppKit.h>
#include <assert.h>

// Compile the packaged adapter against a unique, non-general pasteboard.
// The test never saves, reads or restores the user's clipboard.
static NSPasteboard *isolated;
@interface NSPasteboard (TermDeskTest)
+ (NSPasteboard *)tdPrivatePasteboard;
@end
@implementation NSPasteboard (TermDeskTest)
+ (NSPasteboard *)tdPrivatePasteboard { return isolated; }
@end
#define generalPasteboard tdPrivatePasteboard
#include "../clipboard_darwin.m"
#undef generalPasteboard

static NSDictionary *invoke(const char *action, NSDictionary *input) {
    NSData *encoded = [NSJSONSerialization dataWithJSONObject:input options:0 error:nil];
    char *request = strndup(encoded.bytes, encoded.length);
    char *response = tdClipboard(action, request);
    free(request);
    if (!response) return nil;
    NSData *data = [NSData dataWithBytes:response length:strlen(response)];
    free(response);
    return [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
}
int main(void) {
    @autoreleasepool {
        isolated = [NSPasteboard pasteboardWithUniqueName];
        assert(isolated != nil);
        NSNumber *original = invoke("clipboardRevision", @{})[@"revision"];
        assert(original != nil);
        NSString *fixture = @"测试😀";
        NSDictionary *result = invoke("writeClipboard", @{@"text":fixture,@"revision":original});
        assert(result != nil && [result[@"revision"] integerValue] != original.integerValue);
        assert([invoke("readClipboard", @{})[@"text"] isEqual:fixture]);
        assert(invoke("writeClipboard", @{@"text":@"stale",@"revision":original}) == nil);
        NSArray *paths = @[@"/private/tmp/termdesk-测试.txt"];
        assert(invoke("writeClipboard", @{@"paths":paths}) != nil);
        assert([invoke("readClipboard", @{})[@"paths"] isEqual:paths]);
        [isolated releaseGlobally];
        puts("PASS private NSPasteboard text, file URL, revision and stale write");
    }
    return 0;
}
