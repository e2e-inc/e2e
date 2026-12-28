---
'@e2e-dev/mobile': patch
---

Fix `screen.navigate()` launching a closed app before it opens the link. The link now starts the app, so routers such as Expo Router build the screens behind the linked one and `screen.back()` returns to them. On an iOS simulator, web links and targets with `app.launchArguments` still launch the app first.
