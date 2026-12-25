import type { ReportError } from '../report/build.ts';

const KINDED_CODES: ReadonlySet<string> = new Set(['ENGINE_FAILURE', 'MODEL_PROVIDER_FAILED', 'ERROR']);

const FAILURE_KINDS: readonly (readonly [kind: string, pattern: RegExp])[] = [
  [
    'module',
    /\b(?:Cannot find module|Cannot find package|ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|ERR_REQUIRE_ESM|Failed to resolve import|does not provide an export named|Cannot use import statement outside a module|Module not found)\b/iu,
  ],
  [
    'type-error',
    /\b(?:Cannot read propert(?:y|ies) of|Cannot set propert(?:y|ies) of|is not a function|is not iterable|is not a constructor|Cannot destructure|Cannot convert undefined or null|Assignment to constant variable|(?:undefined|null) is not an object)\b/iu,
  ],
  ['reference-error', /\b(?:is not defined|Cannot access\b[^\n]{0,80}\bbefore initialization)\b/iu],
  [
    'syntax-error',
    /\b(?:Unexpected token|Unexpected end of (?:JSON|input)|is not valid JSON|Unexpected identifier|JSON\.parse|JSON Parse error)\b/iu,
  ],
  ['range-error', /\b(?:Maximum call stack size exceeded|Invalid array length|Invalid time value)\b/iu],
  ['assertion', /\b(?:AssertionError|ERR_ASSERTION|strictEqual|deepStrictEqual)\b/iu],
  ['auth', /\b(?:401|403|unauthori[sz]ed|forbidden|api key|credentials?|authentication)\b/iu],
  ['rate-limit', /\b(?:429|rate.?limits?|quota|too many requests|throttl(?:ed|ing))\b/iu],
  ['overloaded', /\b(?:529|503|overloaded|capacity|service unavailable)\b/iu],
  [
    'timeout',
    /(?:^|[\W_])(?:timed?\s?out|timeouts?|ETIMEDOUT|ERR_TIMED_OUT)(?:$|[\W_])|\b(?:deadline exceeded|ran out of time|did not [^.\n]{1,60} (?:in time|within \d+))\b/iu,
  ],
  ['aborted', /\b(?:AbortError|aborted|cancell?ed(?!\s+reservation\b))\b/iu],
  [
    'tls',
    /\b(?:ERR_SSL_[A-Z0-9_]+|ERR_CERT_[A-Z0-9_]+|ERR_TLS_[A-Z0-9_]+|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|self[- ]signed certificate|certificate has expired|unable to verify the first certificate|ssl handshake|tls handshake)\b/iu,
  ],
  [
    'network',
    /\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|EADDRINUSE|EADDRNOTAVAIL|ERR_CONNECTION_[A-Z_]+|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|ERR_TOO_MANY_REDIRECTS|ERR_HTTP2_[A-Z_]+|ERR_EMPTY_RESPONSE|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_SOCKET_CLOSED|UND_ERR_SOCKET|socket hang up|broken pipe|connection refused|connection reset|network)\b|(?<!\.)\bfetch failed\b/iu,
  ],
  ['server', /\b(?:5\d\d(?!\s*(?:ms|s|px|kb|mb|gb|bytes?)\b)|internal server error|bad gateway|gateway timeout)\b/iu],
  ['bad-request', /\b(?:(?:400|422)(?!\s*(?:ms|s|px|kb|mb|gb|bytes?)\b)|bad request|invalid request|unprocessable)\b/iu],
  ['memory', /\b(?:out of memory|heap|ENOMEM|allocation failed)\b/iu],
  [
    'filesystem',
    /\b(?:ENOSPC|EMFILE|ENFILE|EROFS|EBUSY|EISDIR|ENOTDIR|EEXIST|EXDEV|no space left|disk full|too many open files|read-only file system)\b/iu,
  ],
  ['crash', /\b(?:page crashed|target crashed|renderer crashed|frame\b[^\n]{0,120}\bcrashed|SIGSEGV|SIGABRT|SIGBUS|SIGILL|aw,\s*snap)\b/iu],
  [
    'disconnect',
    /\b(?:connection closed|session detached|transport disconnected|target closed|page closed|tab closed|window closed|browser has been closed|context (?:was )?closed|disconnected)\b/iu,
  ],
  ['navigation', /\b(?:navigated during|execution context was destroyed|frame was detached|navigation failed|net::ERR_[A-Z0-9_]+)\b/iu],
  ['sandbox', /\b(?:sandbox(?:ing)?|no usable sandbox|namespace[^\n]{0,60}operation not permitted)\b/iu],
  [
    'not-installed',
    /\b(?:is not installed|system librar(?:y|ies) (?:is|are) missing|cannot open shared object file|native driver (?:could not be loaded|is not installed)|needs the desktop engine's native driver)\b/iu,
  ],
  [
    'permission',
    /\b(?:EACCES|EPERM|permission denied|not permitted|grant accessibility|screen is locked|through accessibility|access is denied)\b/iu,
  ],
  ['device', /\b(?:simulator|emulator|simctl|xcrun|xcodebuild|adb|idb|devices?|keyguard|screen lock|iOS automation runner)\b/iu],
  ['daemon', /\bdaemon\b/iu],
  ['browser', /\b(?:browser|chromium|chrome|webkit|firefox|cdp)\b/iu],
  [
    'recording',
    /\b(?:video|screencast|ffmpeg|screenshot withheld|screenshot could not be read|screenshot's size|screenshot is not a PNG|download failed|the download of)\b/iu,
  ],
  [
    'runtime',
    /\b(?:cannot open another context on this runtime|cancelled reservation|runtime slot|session state|storage slot|sqlite3|candidate elements|dialog handler|listener failed|malformed doctor check|launched a handle without|wait on its own queue|outside the attempt's artifact directory)\b/iu,
  ],
  [
    'process',
    /\b(?:exited with code|exited before it answered|process exited|did not exit|SIGKILL|SIGTERM|spawn\s+\S+|could not start|could not launch|failed to launch|child process|terminated by signal|listed no window)\b/iu,
  ],
  ['not-found', /\b(?:ENOENT|no such file|not found)\b/iu],
  ['assertion', /\bexpected\b[^\n]{0,160}\bto (?:equal|be|match|contain|have|include|throw)\b/iu],
  ['type-error', /\bTypeError\b/u],
  ['reference-error', /\bReferenceError\b/u],
  ['syntax-error', /\bSyntaxError\b/u],
  ['range-error', /\bRangeError\b/u],
];

export function failureKind(error: ReportError): string[] {
  if (!KINDED_CODES.has(error.code)) return [];
  const kind = FAILURE_KINDS.find(([, pattern]) => pattern.test(error.message))?.[0] ?? 'other';
  return [`${error.code}:${kind}`];
}
