---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes Vision Only
target: android-emulator
kind: act
actions: 3
provider: gateway
model: openai/gpt-6-luna-fast
key: c1c7014d553f9e8e8b84a84df0542642218a875ee4b309d2fd3fc27205365b68
call: d1ce3fa7384073f6ada54fc078e2d5f998b4ed846c04015aec7d9749813530e0
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=12f74505 platform=f60ed56a engineName=d524c1a0 appIdentity=1b866cd5 agentContextDigest=f5f6d9ce
checksum: 42766532e03d551dc76ed0187a8f07f51ef86fca6ad41ab9502585fecef043ec
summary: Tapped the square, circle, and diamond in the instructed order. The screen displays “Sequence complete.”
---

```js
await screen.tapAt({x:'69%',y:'61%'});
await screen.tapAt({x:'31%',y:'61%'});
await screen.tapAt({x:'50%',y:'61%'});
await expect(screen.getByText('Sequence complete')).toBeVisible();
```
