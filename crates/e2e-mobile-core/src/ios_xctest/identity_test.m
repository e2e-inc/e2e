#import "Identity.h"

static int failed = 0;

static void Is(NSString *_Nullable found, NSString *_Nullable wanted, const char *what) {
  if (found == wanted || [found isEqual:wanted]) return;
  fprintf(stderr, "%s: %s\n", what, found.UTF8String ?: "nil");
  failed = 1;
}

int main(void) {
  @autoreleasepool {
    Is(Identity(@4530324736, @4), @"4530324736.4", "two numbers");
    Is(Identity(@"4530324736", @4), @"4530324736.4", "a text and a number");
    for (id nothing in @[NSNull.null, @[], NSObject.new, @""]) {
      Is(Identity(nothing, @4), nil, "no place");
      Is(Identity(@4530324736, nothing), nil, "no number");
    }
    Is(Identity(nil, @4), nil, "a missing place");
    Is(Identity(@4530324736, nil), nil, "a missing number");
  }
  return failed;
}
