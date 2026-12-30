import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

/** F10 Code's wordmark, under upstream's component name to keep rebases small. */
export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 166.2 / 72.5;
  return (
    <Svg
      accessibilityLabel="F10"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="0 0 166.2 72.5"
    >
      <ThemedPath
        d="M 13.1,71.3 H 27.8 V 33.2 H 44.9 V 21.7 H 27.8 v -1.4 c 0,-6 3,-8.7 9.3,-8.7 3.8,0 7.3,0.7 10.4,1.9 L 50.3,2.7 C 46.1,1.3 41,0 35.3,0 19.8,0 13.1,9 13.1,20.4 v 1.3 L 0,22.3 v 10.9 h 13.1 z m 46.6,0 H 105.9 V 59.4 h -14.4 V 7.8 H 80.7 c -4.9,2.9 -9.4,4.5 -18,5.8 v 9.1 h 14.1 v 36.7 h -17.1 z m 82.1,1.2 c 14.7,0 24.4,-11.7 24.4,-33.2 0,-21.6 -9.7,-32.7 -24.4,-32.7 -14.7,0 -24.4,11.1 -24.4,32.7 0,21.5 9.7,33.2 24.4,33.2 z m 0,-11.4 c -6.3,0 -11.3,-5.3 -11.3,-21.8 0,-16.5 5,-21.3 11.3,-21.3 6.3,0 11.3,4.8 11.3,21.3 0,16.5 -5,21.8 -11.3,21.8 z m 0,-14.4 c 4.2,0 7.5,-3 7.5,-7.6 0,-4.6 -3.3,-7.6 -7.5,-7.6 -4.2,0 -7.5,3 -7.5,7.6 0,4.6 3.3,7.6 7.5,7.6 z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
