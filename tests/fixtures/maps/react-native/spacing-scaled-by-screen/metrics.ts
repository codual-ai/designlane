import { Dimensions, PixelRatio } from "react-native";

const scale = Dimensions.get("window").width / 375;
export const normalize = (size: number) => Math.round(PixelRatio.roundToNearestPixel(size * scale));

export const ph = normalize(10);
export const pv = normalize(12);
