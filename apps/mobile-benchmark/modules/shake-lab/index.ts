import { NativeModule, requireOptionalNativeModule } from "expo-modules-core";

declare class ShakeLabModule extends NativeModule<{ onShake: () => void }> {}

export function addShakeListener(listener: () => void): () => void {
  const subscription = requireOptionalNativeModule<ShakeLabModule>("ShakeLab")?.addListener("onShake", listener);
  return () => subscription?.remove();
}
