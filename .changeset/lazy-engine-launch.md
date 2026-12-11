---
'e2e': patch
---

Skip engine `prepare` and worker startup for tests that destructure no engine fixture, such as API tests that take only `request`.

A test whose body, hooks, and fixtures read none of `screen`, `agent`, `context`, `app`, `session`, or an engine alias opens no browser or device. Serial groups, setup tests, tests that restore a session, and `e2e run --step` still launch. See [API testing](https://e2e.com/docs/api-testing#without-a-browser).
