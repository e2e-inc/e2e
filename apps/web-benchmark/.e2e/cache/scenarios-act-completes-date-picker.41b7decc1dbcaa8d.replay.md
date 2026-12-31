---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes date-picker
target: web
kind: act
actions: 6
provider: gateway
model: openai/gpt-6-luna-fast
key: 41b7decc1dbcaa8db9da6695d025f5c04f41cac0dbecfadaed1d7eb7085fbcd6
call: d210967697f9b2e60a542d90379d075fb5caa862f8a4fda8f5619c9b61d37005
keyed-by: cacheSchema=23302a03 policyVersion=0caa88c2 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 9dddd535a5fa4dfbe6ace94482745a000ec83f478ef247c07ec3db8a5691bd05
summary: Navigated the calendar from June to September 2026, selected September 17, and confirmed the booking. The page shows “Appointment booked for September 17, 2026”.
---

```js
await screen.getByTestId('date-input').tap();
await screen.getByTestId('next-month-button').tap();
await screen.getByTestId('next-month-button').tap();
await screen.getByTestId('next-month-button').tap();
await screen.getByTestId('day-button-17').tap();
await screen.getByTestId('confirm-button').tap();
await expect(screen.getByTestId('success-message')).toHaveText('Appointment booked for September 17, 2026');
```
