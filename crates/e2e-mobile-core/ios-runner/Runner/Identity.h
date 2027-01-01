// What tells an element from all others. `Private.m` alone includes this; it needs no XCTest, so a test on a Mac can run it.
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

static BOOL Names(id _Nullable part) {
  return [part isKindOfClass:NSNumber.class] || ([part isKindOfClass:NSString.class] && [part length] > 0);
}

/// Nil unless each of the two is a number or a text. Their types are private, and another iOS may give something else.
static NSString *_Nullable Identity(id _Nullable place, id _Nullable number) {
  return Names(place) && Names(number) ? [NSString stringWithFormat:@"%@.%@", place, number] : nil;
}

NS_ASSUME_NONNULL_END
