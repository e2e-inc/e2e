import { NativeModule, requireOptionalNativeModule } from "expo-modules-core";

declare class ShakeLabModule extends NativeModule<{ onShake: () => void }> {}

export const shakeLab = requireOptionalNativeModule<ShakeLabModule>("ShakeLab");
