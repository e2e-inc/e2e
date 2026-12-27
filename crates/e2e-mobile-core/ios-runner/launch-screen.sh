#!/bin/sh
set -eu

# Xcode creates and signs the XCTest app after the test bundle's build phases.
# Without a launch screen iOS can run it with a legacy 320x480 point display.
app="$BUILT_PRODUCTS_DIR/E2EMobileRunner-Runner.app"
plist="$app/Info.plist"
if ! /usr/bin/plutil -extract UILaunchScreen xml1 -o - "$plist" >/dev/null 2>&1; then
    /usr/bin/plutil -insert UILaunchScreen -xml '<dict/>' "$plist"
fi
if [ "$CODE_SIGNING_ALLOWED" = YES ]; then
    identity=-
    if [ "$PLATFORM_NAME" = iphoneos ]; then
        # Scheme actions do not always receive EXPANDED_CODE_SIGN_IDENTITY.
        certs=$(mktemp -d)
        trap 'rm -rf "$certs"' EXIT
        /usr/bin/codesign -d --extract-certificates="$certs/cert" "$app"
        digest=$(/usr/bin/shasum -a 1 "$certs/cert0")
        identity=${digest%% *}
    fi
    /usr/bin/codesign --force --sign "$identity" --preserve-metadata=identifier,entitlements,flags,requirements --timestamp=none "$app"
fi
