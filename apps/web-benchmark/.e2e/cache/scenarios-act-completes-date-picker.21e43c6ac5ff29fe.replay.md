---
format: replay-1
test: tests-agent/scenarios.e2e.ts::act completes date-picker
target: web
kind: act
actions: 6
provider: gateway
model: openai/gpt-6-luna-fast
key: 21e43c6ac5ff29feaa951204bb7eeb451b81d7d7a63bf54beeb22f94ba6076da
call: d210967697f9b2e60a542d90379d075fb5caa862f8a4fda8f5619c9b61d37005
keyed-by: cacheSchema=23302a03 policyVersion=51bd6639 project=2413a78c platform=4b5e57f6 engineName=4b5e57f6 appIdentity=460b8b67 agentContextDigest=5f9d32db
checksum: 65fa788ff144322d2fc5f2a46ceda121a2356cb96b44cd338b8fd6d74653240c
summary: Navigated the calendar to the required month, selected the required day, and confirmed the appointment. The page shows “Appointment booked for September 17, 2026.”
---

```js
{
  const date = screen.getByRole('textbox', 'Select date');
  await expect(date).toBeVisible();
  await date.tap();
}
{
  const instructions = await screen.getByText(/Book an appointment/).textContent();
  const target = instructions.match(/([A-Z][a-z]+) (\d{1,2}), (\d{4})/);
  const monthLabel = screen.getByTestId('month-label');
  const current = await monthLabel.textContent();
  const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const cur = current.match(/([A-Z][a-z]+) (\d{4})/);
  const targetIndex = Number(target[2] ? target[3] : 0) * 12 + months.indexOf(target[1]);
  const currentIndex = Number(cur[2]) * 12 + months.indexOf(cur[1]);
  const steps = targetIndex - currentIndex;
  if (steps < 0) throw new Error('Target month is earlier than current month');
  const next = screen.getByTestId('next-month-button');
  for (let i = 0; i < steps; i++) await next.tap();
  await expect(monthLabel).toHaveText(`${target[1]} ${target[3]}`);
}
const instructions = await screen.getByText(/Book an appointment/).textContent();
const match = instructions.match(/([A-Z][a-z]+) (\d{1,2}), (\d{4})/);
const day = match[2];
const dayButton = screen.getByTestId(`day-button-${day}`);
await expect(dayButton).toBeVisible();
await dayButton.tap();
const confirm = screen.getByTestId('confirm-button');
await expect(confirm).toBeVisible();
await confirm.tap();
const success = screen.getByTestId('success-message');
await expect(success).toBeVisible();
await expect(success).toContainText(/Appointment booked for/);
const text = await success.textContent();
const date = text.match(/[A-Z][a-z]+ \d{1,2}, \d{4}/);
await expect(date !== null).toBe(true);
```
