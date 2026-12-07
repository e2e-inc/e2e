/**
 * The sim-remote release `argent()` downloads when neither `simRemote` nor `SIM_REMOTE_BIN` is set,
 * with the sha256 of each asset, keyed by `${process.platform}-${process.arch}`. A release asset
 * replaced upstream fails the check and is never run.
 */
export const SIM_REMOTE: { readonly version: string; readonly assets: Partial<Record<string, { readonly name: string; readonly sha256: string }>> } = {
  version: '1.3.1',
  assets: {
    'darwin-arm64': { name: 'sim-remote-aarch64-apple-darwin', sha256: 'ecc99df724e83cae390ef9533dcfed7c1ed01a1103ebbc745dc07c508dd646da' },
    'linux-x64': { name: 'sim-remote-x86_64-unknown-linux-gnu', sha256: 'cd611fee12e73c4203cbc7b21ba7cb77965d0e303cc816f0f89038a4fae9812b' },
    'linux-arm64': { name: 'sim-remote-aarch64-unknown-linux-gnu', sha256: '565402b1317441b7813f4a99d8d1bde118eee8a858e3a2aa66db285d43fa080b' },
  },
};
