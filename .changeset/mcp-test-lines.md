---
'e2e': patch
---

`e2e mcp` writes no test line for an action on an off-screen row that only the text inside it can be found by: that line would act on the text, which an engine may refuse. A typed value that holds a secret gets no test line either, since the line would type its redaction; `type_secret` writes one. On a desktop session, a key pressed or text typed on no control is drafted as `desktop.keyboard.press(...)` or `desktop.keyboard.type(...)`. A scroll to a row its list holds out of view, when its role and name are its own, is drafted as `screen.scrollUntilVisible(...)`, and a draft that uses the engine's fixture says to import `test` from the engine's package.
