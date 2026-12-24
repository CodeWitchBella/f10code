import Constants from "expo-constants";

const appVariant = Constants.expoConfig?.extra?.appVariant;

export const T3_CODE_BRAND_MARK_SOURCE =
  appVariant === "preview"
    ? require("../../../../assets/f10-nightly/web-apple-touch-180.png")
    : require("../../../../assets/f10/web-apple-touch-180.png");
