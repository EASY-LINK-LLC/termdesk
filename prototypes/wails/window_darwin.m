#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

// BrowserWindow constrains the outer frame. Once the transparent toolbar
// exists, size the WKWebView to the actual content bounds: Wails 3.1 creates
// the initial parent one point smaller, which otherwise shifts the 900px
// sidebar breakpoint during a resize.
void tdWindowFrame(void *handle,int compact) {
 NSWindow *window=(NSWindow*)handle;
 if (!window) return;
 [window setMinSize:NSMakeSize(900,640)];
 NSRect frame=window.frame;
 NSSize initial=compact?NSMakeSize(900,640):NSMakeSize(1440,920);
 if (compact || (fabs(frame.size.width-initial.width)<=1 && fabs(frame.size.height-initial.height)<=1)) {
  frame.size=initial;
  [window setFrame:frame display:YES animate:NO];
 }
 NSView *content=window.contentView;
 for (NSView *child in content.subviews) {
  if ([child isKindOfClass:WKWebView.class]) [child setFrame:content.bounds];
 }
}
