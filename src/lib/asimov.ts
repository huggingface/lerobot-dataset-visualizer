import { CHART_CONFIG } from "@/utils/constants";

const DELIM = CHART_CONFIG.SERIES_NAME_DELIMITER;

export function isAsimovRobot(robotType: string | null): boolean {
  return /^asimov(?:_1(?:_25dof)?)?$/i.test(robotType ?? "");
}

// Menlo's 25-DoF firmware names. Ankle A/B are coupled motors, not URDF joints.
const DIRECT_JOINTS: Record<string, string> = {};
for (const [sdkSide, side] of [
  ["L", "left"],
  ["R", "right"],
]) {
  for (const name of [
    "Hip_Pitch",
    "Hip_Roll",
    "Hip_Yaw",
    "Knee",
    "Shoulder_Pitch",
    "Shoulder_Roll",
    "Shoulder_Yaw",
    "Elbow",
    "Wrist_Yaw",
  ]) {
    DIRECT_JOINTS[`${sdkSide}_${name}.pos`] =
      `${side}_${name.toLowerCase()}_joint`;
  }
}
for (const name of ["Waist_Yaw", "Neck_Yaw", "Neck_Pitch"]) {
  DIRECT_JOINTS[`${name}.pos`] = `${name.toLowerCase()}_joint`;
}

/**
 * Replay-only columns in URDF joint space, in radians. The recorded data/charts stay untouched.
 * SDK source: menloresearch/menlo-sdk, src/menlo/asimov/robots.py (ANKLE_K_PITCH/ROLL).
 * A = 2.02 * pitch - 0.8 * roll; B = -2.02 * pitch - 0.8 * roll.
 * No joint angles are inferred from the locomotion velocity actions or IMU channels.
 */
export function asimovReplayRow(
  row: Record<string, number>,
): Record<string, number> {
  const out: Record<string, number> = {};
  const prefixes = new Set<string>();
  for (const [key, value] of Object.entries(row)) {
    const [prefix, suffix] = key.split(DELIM);
    if (!suffix) {
      out[key] = value;
      continue;
    }
    prefixes.add(prefix);
    const joint = DIRECT_JOINTS[suffix];
    if (joint) out[`${prefix}${DELIM}${joint}`] = value;
    else if (!/^[LR]_Ankle_[AB]\.pos$/.test(suffix)) out[key] = value;
  }
  for (const prefix of prefixes) {
    for (const [sdkSide, side] of [
      ["L", "left"],
      ["R", "right"],
    ]) {
      const aKey = `${prefix}${DELIM}${sdkSide}_Ankle_A.pos`;
      const bKey = `${prefix}${DELIM}${sdkSide}_Ankle_B.pos`;
      // Both motors are required; never pair state with action, or substitute zero.
      if (!(aKey in row) || !(bKey in row)) continue;
      const a = row[aKey],
        b = row[bKey];
      const valid = Number.isFinite(a) && Number.isFinite(b);
      out[`${prefix}${DELIM}${side}_ankle_pitch_joint`] = valid
        ? (a - b) / 4.04
        : NaN;
      out[`${prefix}${DELIM}${side}_ankle_roll_joint`] = valid
        ? -(a + b) / 1.6
        : NaN;
    }
  }
  return out;
}
