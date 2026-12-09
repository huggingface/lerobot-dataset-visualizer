export type AngleUnit = "ticks" | "degrees" | "radians";

const SO101_ARM_JOINTS = new Set([
  "shoulder_pan",
  "shoulder_lift",
  "elbow_flex",
  "wrist_flex",
  "wrist_roll",
]);

/** A known arm unit does not also describe the SO-101 gripper channel. */
export function so101ReplayUnit(
  auto: AngleUnit,
  override: AngleUnit | undefined,
  joint: string,
): AngleUnit {
  return override && SO101_ARM_JOINTS.has(joint) ? override : auto;
}
