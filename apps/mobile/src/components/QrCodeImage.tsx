import { QrCode } from "@t3tools/shared/qrCode";
import { qrCodePath } from "@t3tools/shared/qrCodePath";
import { View } from "react-native";
import Svg, { Path } from "react-native-svg";

const QUIET_MODULES = 4;

/** Black on white in dark mode too: many scanners can't read an inverted code. */
export function QrCodeImage(props: {
  readonly value: string;
  readonly size: number;
  readonly accessibilityLabel: string;
}) {
  const code = QrCode.encodeText(props.value, QrCode.Ecc.LOW);
  const modules = code.size + QUIET_MODULES * 2;
  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={props.accessibilityLabel}
      className="overflow-hidden rounded-xl"
      style={{ backgroundColor: "#ffffff" }}
    >
      <Svg width={props.size} height={props.size} viewBox={`0 0 ${modules} ${modules}`}>
        <Path d={qrCodePath(code, QUIET_MODULES)} fill="#000000" />
      </Svg>
    </View>
  );
}
