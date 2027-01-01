---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Photo Picker
target: ios-simulator
kind: act
actions: 2
provider: e2e.chat
model: openai/gpt-6-luna-fast
key: c60c7c22fb6770d05eb06283383471c80256c1aec8af53c83dced2cf6dbc7bda
call: 6630219e836fd4b275cfb336d72511909cfbe4dd38551537d34003773b799d6e
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=12f74505 platform=48ee0460 engineName=d524c1a0 appIdentity=8ead0e4a agentContextDigest=f5f6d9ce
checksum: a011b56020f26110db7fab584edbdeb24633260b3bec8230bbc4345a3949e176
summary: "Selected the most recent photo, dated October 15 at 10:27 AM. The screen confirms: “Receipt attached: icon.png.”"
---

```js
await screen.getByTestId('choose-photo').tap();
await screen.getByRole('image', 'Photo, October 15, 10:27 AM').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Receipt attached: icon.png');
```
