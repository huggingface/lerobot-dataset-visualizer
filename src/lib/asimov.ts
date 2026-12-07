import { CHART_CONFIG } from "@/utils/constants";

const DELIM = CHART_CONFIG.SERIES_NAME_DELIMITER;

export function isAsimovRobot(robotType: string | null): boolean {
  return /^asimov(?:_1(?:_25dof)?)?$/i.test(robotType ?? "");
}

/** Command-integrated planar poses, not measured odometry. Starts at the origin each episode. */
export function asimovPlanarPoses(
  rows: Record<string, number>[],
  fps: number,
  height: number,
): number[][] | null {
  if (!rows.length || !Number.isFinite(height)) return null;
  const keys = ["x.vel", "y.vel", "theta.vel"].map((k) => `action${DELIM}${k}`);
  if (rows.some((row) => keys.some((key) => !Number.isFinite(row[key]))))
    return null;
  const hasTimestamps = rows.some((row) => "timestamp" in row);
  if (!hasTimestamps && (!Number.isFinite(fps) || fps <= 0)) return null;
  const times = rows.map((row, i) => (hasTimestamps ? row.timestamp : i / fps));
  if (times.some((t, i) => !Number.isFinite(t) || (i > 0 && t < times[i - 1])))
    return null;
  let x = 0,
    y = 0,
    yaw = 0;
  const poses = rows.map((_, i) => {
    if (i > 0) {
      // The action at frame i-1 applies over the following interval. Forward/left are
      // body-frame m/s; counter-clockwise yaw is deg/s. Integrate a constant planar twist.
      const dt = times[i] - times[i - 1];
      const [vx, vy, omega] = keys.map((key) => rows[i - 1][key]);
      const turn = ((omega * Math.PI) / 180) * dt;
      const half = turn / 2;
      const distanceScale =
        dt * (Math.abs(half) < 1e-8 ? 1 : Math.sin(half) / half);
      const heading = yaw + half;
      x += distanceScale * (Math.cos(heading) * vx - Math.sin(heading) * vy);
      y += distanceScale * (Math.sin(heading) * vx + Math.cos(heading) * vy);
      yaw += turn;
    }
    return [x, y, height, 0, 0, Math.sin(yaw / 2), Math.cos(yaw / 2)];
  });
  return poses.every((pose) => pose.every(Number.isFinite)) ? poses : null;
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
