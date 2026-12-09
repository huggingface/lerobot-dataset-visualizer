"use client";

import React, {
  useState,
  useEffect,
  useRef,
  useMemo,
  useCallback,
} from "react";
import { Canvas, useThree, useFrame } from "@react-three/fiber";
import {
  OrbitControls,
  Grid,
  Html,
  Environment,
  Lightformer,
} from "@react-three/drei";
import * as THREE from "three";
import { loadUsd, type LoadResult } from "@huggingface/usd-web-viewer";
import type { EpisodeData } from "@/app/[org]/[dataset]/[episode]/fetch-data";
import { loadEpisodeFlatChartData } from "@/app/[org]/[dataset]/[episode]/fetch-data";
import ReplayPlaybackBar from "@/components/replay-playback-bar";
import {
  TipTrail,
  trailStyle,
  type TrailMode,
} from "@/components/replay-trail";
import {
  asimovPlanarPoses,
  asimovReplayRow,
  isAsimovRobot,
} from "@/lib/asimov";
import { tipSide } from "@/lib/trail";
import { so101ReplayUnit, type AngleUnit } from "@/lib/replay-angle-unit";
import RobotLoader, { type LoaderRobot } from "@/components/robot-loader";
import { CHART_CONFIG } from "@/utils/constants";
import { getDatasetVersionAndInfo } from "@/utils/versionUtils";
import type { DatasetMetadata } from "@/utils/parquetUtils";
import { useTheme } from "@/utils/theme";

const SERIES_DELIM = CHART_CONFIG.SERIES_NAME_DELIMITER;
const DEG2RAD = Math.PI / 180;

/// USD models of the robots: each draws its robot and, through its joints, moves it.
const USD_BASE_URL =
  "https://huggingface.co/datasets/lerobot/robot-usds/resolve/main";

/// Kept for the session: the viewer remounts on every visit to the 3D Replay tab.
const usdBlobCache = new Map<string, Promise<Blob>>();

function loadUsdBlob(url: string): Promise<Blob> {
  let loading = usdBlobCache.get(url);
  if (!loading) {
    loading = fetch(url)
      .then((res) => {
        if (!res.ok)
          throw new Error(`Failed to load USD ${url} (HTTP ${res.status})`);
        return res.blob();
      })
      .catch((err) => {
        usdBlobCache.delete(url);
        throw err;
      });
    usdBlobCache.set(url, loading);
  }
  return loading;
}

/**
 * Starts downloading a robot's model into the cache. The viewer only mounts once the episode data has
 * loaded, and the model used to start downloading only then; calling this earlier overlaps the two.
 */
export function prefetchRobotModel(
  robotType: string | null,
  columns: string[],
) {
  /// A failed download leaves the cache, so the viewer tries again and reports it.
  loadUsdBlob(getRobotConfig(robotType, columns).usdUrl).catch(() => {});
}

/// Unitree's Dex1-1 grippers record `left_gripper | gripper_pos`, or `kLeftGripper`.
function hasDex1Grippers(columns: string[]): boolean {
  return columns.some((c) =>
    /\.(left|right)_gripper \||\| k(left|right)gripper$/i.test(c),
  );
}

/// `columns` as in the episode's chart data (`feature | name`), to tell the G1's hands apart.
function getRobotConfig(
  robotType: string | null,
  columns: string[],
): {
  robot: LoaderRobot;
  usdUrl: string;
  scale: number;
  /** Height of the model's root above the floor when the data has no base pose. */
  restHeight: number;
} {
  if (isAsimovRobot(robotType)) {
    return {
      robot: "asimov",
      usdUrl: `${USD_BASE_URL}/asimov_1_25dof/simready_usd/asimov_1_25dof.usd`,
      scale: 1,
      // Pelvis-to-ground distance from the URDF's visual bounds at zero joint angles.
      restHeight: 0.63034733,
    };
  }
  const lower = (robotType ?? "").toLowerCase();
  if (lower.includes("g1") || lower.includes("unitree")) {
    if (lower.includes("inspire")) {
      return {
        robot: "g1",
        usdUrl: `${USD_BASE_URL}/g1_body29_inspire/simready_usd/g1_body29_inspire.usd`,
        scale: 1,
        restHeight: 0.793,
      };
    }
    if (lower.includes("brainco")) {
      return {
        robot: "g1",
        usdUrl: `${USD_BASE_URL}/g1_body29_brainco/simready_usd/g1_body29_brainco.usd`,
        scale: 1,
        restHeight: 0.793,
      };
    }
    if (hasDex1Grippers(columns)) {
      return {
        robot: "g1",
        usdUrl: `${USD_BASE_URL}/g1_body29_dex1/simready_usd/g1_body29_dex1.usd`,
        scale: 1,
        restHeight: 0.793,
      };
    }
    return {
      robot: "g1",
      usdUrl: `${USD_BASE_URL}/g1_body29_hand14/simready_usd/g1_body29_hand14.usd`,
      scale: 1,
      /// The pelvis, standing on straight legs.
      restHeight: 0.793,
    };
  }
  if (lower.includes("openarm")) {
    return {
      robot: "openarm",
      usdUrl: `${USD_BASE_URL}/openarm_bimanual/simready_usd/openarm_bimanual.usd`,
      scale: 3,
      restHeight: 0,
    };
  }
  return {
    robot: "so101",
    usdUrl: `${USD_BASE_URL}/so101_new_calib/simready_usd/so101_new_calib.usd`,
    scale: 10,
    restHeight: 0,
  };
}

// Detect unit: servo ticks (0-4096), degrees (>6.28), or radians

/**
 * Decided once for the episode, from the largest value its joints take. Decided frame by frame, a
 * frame whose joints all happened to sit near zero read degrees as radians, and the arm jumped.
 */
function detectAngleUnit(maxAbs: number): AngleUnit {
  if (maxAbs > 360) return "ticks";
  if (maxAbs > 6.3) return "degrees";
  return "radians";
}

function toRadians(value: number, unit: AngleUnit): number {
  if (unit === "ticks") return ((value - 2048) / 2048) * Math.PI;
  if (unit === "degrees") return value * DEG2RAD;
  return value;
}

/** Joints set by their own rules, not read as angles. */
function isSpecialJoint(joint: string): boolean {
  return (
    joint.toLowerCase().includes("finger_joint1") ||
    INSPIRE_JOINT.test(joint) ||
    BRAINCO_JOINT.test(joint) ||
    joint.includes("_dex1_finger_joint_")
  );
}

/** Where the robot is at one frame: joint values by joint name, and the base pose (x y z qx qy qz qw). */
type FramePose = { joints: Record<string, number>; base: number[] };

function groupColumnsByPrefix(keys: string[]): Record<string, string[]> {
  const groups: Record<string, string[]> = {};
  for (const key of keys) {
    if (key === "timestamp") continue;
    const parts = key.split(SERIES_DELIM);
    const feature = parts.length > 1 ? parts[0].trim() : "other";
    /// Features split under observation.state or action (Unitree's left_arm, lower_body...) are one
    /// source, so a robot's joints map from all of them.
    const prefix =
      feature.match(/^(observation\.state|action)\./)?.[1] ?? feature;
    if (!groups[prefix]) groups[prefix] = [];
    groups[prefix].push(key);
  }
  return groups;
}

// Unitree G1 SDK column suffix → joint name. Unitree's own datasets leave out the `.q`.
const G1_SDK_TO_JOINT: Record<string, string> = {
  "klefthippitch.q": "left_hip_pitch_joint",
  "klefthiproll.q": "left_hip_roll_joint",
  "klefthipyaw.q": "left_hip_yaw_joint",
  "kleftknee.q": "left_knee_joint",
  "kleftanklepitch.q": "left_ankle_pitch_joint",
  "kleftankleroll.q": "left_ankle_roll_joint",
  "krighthippitch.q": "right_hip_pitch_joint",
  "krighthiproll.q": "right_hip_roll_joint",
  "krighthipyaw.q": "right_hip_yaw_joint",
  "krightknee.q": "right_knee_joint",
  "krightanklepitch.q": "right_ankle_pitch_joint",
  "krightankleroll.q": "right_ankle_roll_joint",
  "kwaistyaw.q": "waist_yaw_joint",
  "kwaistroll.q": "waist_roll_joint",
  "kwaistpitch.q": "waist_pitch_joint",
  "kleftshoulderpitch.q": "left_shoulder_pitch_joint",
  "kleftshoulderroll.q": "left_shoulder_roll_joint",
  "kleftshoulderyaw.q": "left_shoulder_yaw_joint",
  "kleftelbow.q": "left_elbow_joint",
  "kleftwristroll.q": "left_wrist_roll_joint",
  "kleftwristpitch.q": "left_wrist_pitch_joint",
  "kleftwristyaw.q": "left_wrist_yaw_joint",
  "krightshoulderpitch.q": "right_shoulder_pitch_joint",
  "krightshoulderroll.q": "right_shoulder_roll_joint",
  "krightshoulderyaw.q": "right_shoulder_yaw_joint",
  "krightelbow.q": "right_elbow_joint",
  "krightwristroll.q": "right_wrist_roll_joint",
  "krightwristpitch.q": "right_wrist_pitch_joint",
  "krightwristyaw.q": "right_wrist_yaw_joint",
  "klefthandthumb0.q": "left_hand_thumb_0_joint",
  "klefthandthumb1.q": "left_hand_thumb_1_joint",
  "klefthandthumb2.q": "left_hand_thumb_2_joint",
  "klefthandmiddle0.q": "left_hand_middle_0_joint",
  "klefthandmiddle1.q": "left_hand_middle_1_joint",
  "klefthandindex0.q": "left_hand_index_0_joint",
  "klefthandindex1.q": "left_hand_index_1_joint",
  "krighthandthumb0.q": "right_hand_thumb_0_joint",
  "krighthandthumb1.q": "right_hand_thumb_1_joint",
  "krighthandthumb2.q": "right_hand_thumb_2_joint",
  "krighthandmiddle0.q": "right_hand_middle_0_joint",
  "krighthandmiddle1.q": "right_hand_middle_1_joint",
  "krighthandindex0.q": "right_hand_index_0_joint",
  "krighthandindex1.q": "right_hand_index_1_joint",
};
/// The body's 29 joints, in Unitree's motor order.
const G1_BODY_JOINTS = Object.values(G1_SDK_TO_JOINT).slice(0, 29);
/// Unitree's whole-body (SMPL) datasets record each hand's six motors as `hand_state | finger_0` to
/// `finger_5` (left), then `finger_6` to `finger_11` (right), in an order that depends on the hand.
const INSPIRE_FINGERS = [
  "index",
  "middle",
  "ring",
  "little",
  "thumb_oc",
  "thumb_lat",
];
const BRAINCO_FINGERS = [
  "thumb_oc",
  "thumb_lat",
  "index",
  "middle",
  "ring",
  "little",
];

function autoMatchJoints(
  jointNames: string[],
  columnKeys: string[],
): Record<string, string> {
  const mapping: Record<string, string> = {};
  const suffixes = columnKeys.map((k) =>
    (k.split(SERIES_DELIM).pop()?.trim() ?? k).toLowerCase(),
  );

  /// A side named by the feature rather than the column (`left_arm | shoulder_pitch`) joins the name.
  const sided = columnKeys.map((k, i) => {
    const side = k.split(SERIES_DELIM)[0].match(/\.(left|right)_[^.]*$/)?.[1];
    return side && !suffixes[i].startsWith(`${side}_`)
      ? `${side}_${suffixes[i]}`
      : suffixes[i];
  });

  // Build reverse lookup: joint name → column key (for G1 SDK-style columns)
  const g1Reverse = new Map<string, string>();
  for (let i = 0; i < suffixes.length; i++) {
    /// Unitree's whole-body (SMPL) datasets: `robot_q_current | q_7` to `q_35` are the body's joints,
    /// after the root's pose.
    const q = columnKeys[i].includes("robot_q_current")
      ? suffixes[i].match(/^q_(\d+)$/)
      : null;
    const jointName = q
      ? G1_BODY_JOINTS[Number(q[1]) - 7]
      : (G1_SDK_TO_JOINT[suffixes[i]] ?? G1_SDK_TO_JOINT[`${suffixes[i]}.q`]);
    if (jointName) g1Reverse.set(jointName, columnKeys[i]);
  }

  for (const jointName of jointNames) {
    const lower = jointName.toLowerCase();

    // Exact match on column suffix
    const exactIdx = suffixes.findIndex((s) => s === lower);
    if (exactIdx >= 0) {
      mapping[jointName] = columnKeys[exactIdx];
      continue;
    }

    // G1 / Unitree SDK name match
    const g1Col = g1Reverse.get(lower);
    if (g1Col) {
      mapping[jointName] = g1Col;
      continue;
    }

    // Without the `_joint` suffix: left_hip_pitch_joint → `left_hip_pitch`, or `hip_pitch` in left_leg
    const sidedIdx = sided.indexOf(lower.replace(/_joint$/, ""));
    if (sidedIdx >= 0) {
      mapping[jointName] = columnKeys[sidedIdx];
      continue;
    }

    // OpenArm: openarm_(left|right)_joint(\d+) → (left|right)_joint_(\d+) or (left|right)_joint(\d+),
    // whole words so joint1 doesn't take joint10
    const armMatch = lower.match(/^openarm_(left|right)_joint(\d+)$/);
    if (armMatch) {
      const pattern = new RegExp(
        `(^|_)${armMatch[1]}_joint_?${armMatch[2]}(\\D|$)`,
      );
      const idx = suffixes.findIndex((s) => pattern.test(s));
      if (idx >= 0) {
        mapping[jointName] = columnKeys[idx];
        continue;
      }
    }

    // OpenArm: openarm_(left|right)_finger_joint1 → (left|right)_gripper
    const fingerMatch = lower.match(/^openarm_(left|right)_finger_joint1$/);
    if (fingerMatch) {
      const pattern = `${fingerMatch[1]}_gripper`;
      const idx = suffixes.findIndex((s) => s.includes(pattern));
      if (idx >= 0) {
        mapping[jointName] = columnKeys[idx];
        continue;
      }
    }

    // Dex1: both fingers of (left|right)_dex1 → `left_gripper | gripper_pos` or `kLeftGripper`
    const dex1Match = lower.match(/^(left|right)_dex1_finger_joint_[12]$/);
    if (dex1Match) {
      const idx = sided.findIndex((s) =>
        s
          .replace(/^k/, "")
          .replace(/_/g, "")
          .startsWith(`${dex1Match[1]}gripper`),
      );
      if (idx >= 0) {
        mapping[jointName] = columnKeys[idx];
        continue;
      }
    }

    // Inspire: (L|R)_<finger>_proximal_joint and the thumb's yaw and pitch → `left_fig6d | index`,
    // `little`, `thumb_lat` and `thumb_oc`
    const inspireMatch = lower.match(INSPIRE_JOINT);
    if (inspireMatch) {
      const [, side, finger, thumbAxis] = inspireMatch;
      const name =
        finger === "pinky"
          ? "little"
          : thumbAxis === "yaw"
            ? "thumb_lat"
            : thumbAxis === "pitch"
              ? "thumb_oc"
              : finger;
      const idx = sided.indexOf(`${side === "l" ? "left" : "right"}_${name}`);
      const fingerIdx = suffixes.indexOf(
        `finger_${(side === "l" ? 0 : 6) + INSPIRE_FINGERS.indexOf(name)}`,
      );
      if (idx >= 0 || fingerIdx >= 0) {
        mapping[jointName] = columnKeys[idx >= 0 ? idx : fingerIdx];
        continue;
      }
    }

    // BrainCo: <side>_<finger>_proximal_joint and the thumb's metacarpal (sideways) and proximal
    // (bending) joints → `left_fig6d | index`, `little`, `thumb_lat` and `thumb_oc`
    const braincoMatch = lower.match(BRAINCO_JOINT);
    if (braincoMatch) {
      const [, side, finger, thumbJoint] = braincoMatch;
      const name =
        finger === "pinky"
          ? "little"
          : thumbJoint === "metacarpal"
            ? "thumb_lat"
            : thumbJoint === "proximal"
              ? "thumb_oc"
              : finger;
      const idx = sided.indexOf(`${side}_${name}`);
      const fingerIdx = suffixes.indexOf(
        `finger_${(side === "left" ? 0 : 6) + BRAINCO_FINGERS.indexOf(name)}`,
      );
      if (idx >= 0 || fingerIdx >= 0) {
        mapping[jointName] = columnKeys[idx >= 0 ? idx : fingerIdx];
        continue;
      }
    }

    // Generic fuzzy fallback
    const fuzzy = columnKeys.find((k) => k.toLowerCase().includes(lower));
    if (fuzzy) mapping[jointName] = fuzzy;
  }
  return mapping;
}

const BASE_POSE_NAMES = ["x", "y", "z", "qx", "qy", "qz", "qw"];
const Z_UP_TO_Y_UP = new THREE.Quaternion().setFromAxisAngle(
  new THREE.Vector3(1, 0, 0),
  -Math.PI / 2,
);

/// The columns of a floating base's pose in the world (x, y, z, qx, qy, qz, qw), such as Unitree's
/// `state_base_pose`.
function findBasePoseColumns(columnKeys: string[]): string[] | null {
  const features = columnKeys.map((k) => k.split(SERIES_DELIM)[0]);
  const feature = features.find((f) => f.endsWith("base_pose"));
  /// Unitree's whole-body (SMPL) datasets start `robot_q_current` with the root's x, y, z, qw, qx,
  /// qy, qz.
  const qFeature = features.find((f) => f.endsWith("robot_q_current"));
  const columns = feature
    ? BASE_POSE_NAMES.map((n) => `${feature}${SERIES_DELIM}${n}`)
    : qFeature
      ? [0, 1, 2, 4, 5, 6, 3].map((i) => `${qFeature}${SERIES_DELIM}q_${i}`)
      : null;
  return columns?.every((c) => columnKeys.includes(c)) ? columns : null;
}

const SINGLE_ARM_TIP_NAMES = [
  "gripper_frame_link",
  "gripperframe",
  "gripper_link",
  "gripper",
];
const DUAL_ARM_TIP_NAMES = ["openarm_left_hand_tcp", "openarm_right_hand_tcp"];
/// The hands' palms (Dex3) or bases (Inspire, BrainCo), or the Dex1 grippers' bases: all on the
/// wrist's flange.
const G1_TIP_NAMES = [
  "left_hand_palm_link",
  "right_hand_palm_link",
  "left_dex1_base_link",
  "right_dex1_base_link",
  "L_hand_base_link",
  "R_hand_base_link",
  "left_base_link",
  "right_base_link",
];
/// Unitree's Dex1-1 gripper motor turns 5.4 rad from closed to open, each finger sliding from
/// -0.02 m to 0.0245 m.
const DEX1_MOTOR_TRAVEL = 5.4;
const DEX1_FINGER_CLOSED = -0.02;
const DEX1_FINGER_OPEN = 0.0245;
/// The Inspire hands' motors: a finger's proximal joint, or the thumb's yaw or pitch. The other
/// finger joints follow them (mimic joints).
const INSPIRE_JOINT =
  /^([lr])_(index|middle|ring|pinky|thumb)_proximal(?:_(yaw|pitch))?_joint$/i;

/**
 * An Inspire motor's joint angle from its recorded value, 1 open to 0 closed (Unitree's
 * xr_teleoperate): fingers curl to 1.7 rad, the thumb bends to 0.5 rad and turns from 1.3 to -0.1 rad.
 */
function inspireJointValue(joint: string, open: number): number {
  if (joint.endsWith("_yaw_joint")) return 1.3 - 1.4 * open;
  if (joint.endsWith("_pitch_joint")) return 0.5 * (1 - open);
  return 1.7 * (1 - open);
}

/// The BrainCo hands' motors: a finger's proximal joint, or the thumb's metacarpal or proximal
/// joint. The distal joints follow them (mimic joints).
const BRAINCO_JOINT =
  /^(left|right)_(?:(index|middle|ring|pinky)_proximal|thumb_(metacarpal|proximal))_joint$/i;

/**
 * A BrainCo motor's joint angle from its recorded value, 1 open to 0 closed: Unitree records one
 * minus the hand's closure, which spans each joint's range (1.52 rad for the thumb's metacarpal
 * joint, 1.05 for its proximal joint, 1.47 for the fingers).
 */
function braincoJointValue(joint: string, open: number): number {
  if (joint.endsWith("_thumb_metacarpal_joint")) return 1.5184 * (1 - open);
  if (joint.endsWith("_thumb_proximal_joint")) return 1.0472 * (1 - open);
  return 1.4661 * (1 - open);
}

/// A joint whose limits are equal, like the BrainCo fingertips', stays where they put it.
function isLocked(joint: LoadResult["joints"][number]): boolean {
  return (
    (joint.kind === "revolute" || joint.kind === "prismatic") &&
    joint.lower !== null &&
    joint.lower === joint.upper
  );
}
/** How much of the past the trail's bright tail covers, in seconds of the episode. */
const TRAIL_SECONDS = 2;
/** How far either side of now the whole episode's path shows in full, in seconds. */
const TRAIL_CONTEXT_SECONDS = 12;
/** Above this height, in meters, the trail casts no shadow on the floor. */
const TRAIL_SHADOW_HEIGHT = 0.35;
/** Time the episode's path may take from the page per slice of work, in milliseconds. */
const PATH_SLICE_MS = 10;

/** Drivable joints by name, as `RobotScene` keeps them. */
type JointMap = Map<string, { path: string; revolute: boolean }>;

const poseQuaternion = new THREE.Quaternion();

/**
 * Puts the model where a frame has it. The robot stays above the origin, where the camera looks,
 * and the floor moves under it; the robots' USDs are Z-up, like the base pose.
 */
function applyPose(
  model: LoadResult,
  joints: JointMap,
  pose: FramePose,
  scale: number,
): void {
  const [, , z, qx, qy, qz, qw] = pose.base;
  model.root.position.set(0, z * scale, 0);
  model.root.quaternion
    .copy(Z_UP_TO_Y_UP)
    .multiply(poseQuaternion.set(qx, qy, qz, qw));
  const positions: Record<string, number> = {};
  for (const [name, value] of Object.entries(pose.joints)) {
    const joint = joints.get(name);
    if (joint) positions[joint.path] = joint.revolute ? value / DEG2RAD : value;
  }
  model.setJointPositions(positions);
}

/**
 * Frames the robot's world-space bounding box. Models can have a world→base offset (SO-arm does) that
 * puts the robot far from origin, so a fixed camera pose crops the arm.
 */
function fitCameraToRobot(
  robot: THREE.Object3D,
  camera: THREE.Camera,
  controls: unknown,
  /** The trails' paths: framed with the robot, so the workspace it moves through is in view. */
  paths?: THREE.Box3,
) {
  const bbox = new THREE.Box3().setFromObject(robot);
  if (bbox.isEmpty()) return;
  if (paths && !paths.isEmpty()) {
    const both = bbox.clone().union(paths);
    // A route walked across the room would shrink the robot to a speck: frame the robot alone.
    const robotSize = bbox.getSize(new THREE.Vector3()).length();
    if (both.getSize(new THREE.Vector3()).length() <= robotSize * 2.5)
      bbox.copy(both);
  }
  const center = bbox.getCenter(new THREE.Vector3());
  const sizeVec = bbox.getSize(new THREE.Vector3());
  const maxDim = Math.max(sizeVec.x, sizeVec.y, sizeVec.z);
  const fov = ((camera as THREE.PerspectiveCamera).fov ?? 45) * (Math.PI / 180);
  const distance = (maxDim / 2 / Math.tan(fov / 2)) * 1.6;
  const dir = new THREE.Vector3(1, 0.85, 1).normalize();
  camera.position.copy(center).addScaledVector(dir, distance);
  camera.lookAt(center);
  (camera as THREE.PerspectiveCamera).updateProjectionMatrix?.();
  const orbit = controls as { target?: THREE.Vector3; update?: () => void };
  if (orbit?.target) {
    orbit.target.copy(center);
    orbit.update?.();
  }
}

const TRAIL_MODE_KEY = "lerobot-viz-replay-trail";

/** The trail chosen on an earlier visit; the whole episode's path by default. */
function readTrailMode(): TrailMode {
  try {
    const stored = localStorage.getItem(TRAIL_MODE_KEY);
    if (stored === "off" || stored === "recent" || stored === "episode")
      return stored;
  } catch {
    // Storage blocked: the default.
  }
  return "episode";
}

/** Frames to wait for joint values before fitting anyway (a robot with no mapped joints). */
const MAX_FIT_WAIT_FRAMES = 30;
/** How long the first fit waits for the trails' paths, to frame them too, in milliseconds. */
const MAX_PATH_WAIT_MS = 2500;

// ─── Robot scene (imperative, inside Canvas) ───
function RobotScene({
  robot,
  usdUrl,
  jointValues,
  basePose,
  onJointsLoaded,
  onTrailSides,
  poseAt,
  totalFrames,
  frame,
  fps,
  trailMode,
  dark,
  scale,
}: {
  robot: LoaderRobot;
  usdUrl: string;
  jointValues: Record<string, number>;
  basePose: number[];
  onJointsLoaded: (names: string[]) => void;
  /** Which side each trail is on, once the model's tool points are known. */
  onTrailSides: (sides: ("left" | "right" | null)[]) => void;
  /** The pose at any frame of the episode, for its path. */
  poseAt: (frame: number) => FramePose;
  totalFrames: number;
  frame: number;
  fps: number;
  trailMode: TrailMode;
  dark: boolean;
  scale: number;
}) {
  const { scene, size, viewport, invalidate } = useThree();
  const modelRef = useRef<LoadResult | null>(null);
  /// Bumped when a model loads, so the path is worked out for it.
  const [modelVersion, setModelVersion] = useState(0);
  /// The joints the data drives, by name: a mimic joint follows its joint and a locked one doesn't
  /// move, so neither is one.
  const jointsRef = useRef<JointMap>(new Map());
  /// Prim paths whose positions the trails follow.
  const tipPathsRef = useRef<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  /// Fixed to the floor, which moves under the robot when the data has a base pose: the trails
  /// live in it, so a path walked across the room stays where it was walked.
  const floor = useMemo(() => new THREE.Group(), []);
  const trailsRef = useRef<TipTrail[]>([]);
  const darkRef = useRef(dark);
  darkRef.current = dark;
  /// Set once the model loads; the frame loop fits the camera on the first frame that has the
  /// episode's pose applied, since the joint values arrive a render later.
  const pendingFitRef = useRef(false);
  const pendingFitFramesRef = useRef(0);
  const pendingFitSinceRef = useRef(0);
  /// Whether the trails have the current episode's path.
  const pathReadyRef = useRef(false);

  useEffect(() => {
    scene.add(floor);
    return () => {
      scene.remove(floor);
    };
  }, [scene, floor]);

  /// useFrame applies these, so R3F can't tell they changed: request a frame.
  useEffect(() => {
    invalidate();
  }, [jointValues, basePose, frame, trailMode, dark, invalidate]);

  useEffect(() => {
    trailsRef.current.forEach((trail, t) =>
      trail.setStyle(trailStyle(tipSide(tipPathsRef.current[t] ?? ""), dark)),
    );
  }, [dark]);

  useEffect(() => {
    setError(null);
    let cancelled = false;
    let model: LoadResult | undefined;
    let trails: TipTrail[] = [];
    /// Loaded from memory, so the session cache spares a download on every visit to the tab.
    const name = usdUrl.slice(usdUrl.lastIndexOf("/") + 1);
    loadUsdBlob(usdUrl)
      .then((blob) => loadUsd(name, { files: new Map([[name, blob]]) }))
      .then((loaded) => {
        if (cancelled) return loaded.dispose();
        model = loaded;
        modelRef.current = loaded;
        const { root, info, joints } = loaded;
        /// On top of meters per unit, which the loader sets.
        root.scale.multiplyScalar(scale);
        root.traverse((c) => {
          c.castShadow = true;
          if (robot !== "openarm") c.receiveShadow = true;
        });
        scene.add(root);

        /// Frames are often meshless points, like a gripper's tip; the G1's palms are meshes.
        const prims = [
          ...info.physics.bodies.map((b) => b.path),
          ...info.physics.frames.map((f) => f.path),
          ...root.children.map((c) => c.name),
        ];
        const tips: string[] = [];
        for (const tipName of robot === "asimov"
          ? ["left_wrist_yaw_link", "right_wrist_yaw_link"]
          : robot === "g1"
            ? G1_TIP_NAMES
            : robot === "openarm"
              ? DUAL_ARM_TIP_NAMES
              : SINGLE_ARM_TIP_NAMES) {
          const path = prims.find((p) => p.endsWith(`/${tipName}`));
          if (path) tips.push(path);
          if (robot === "so101" && tips.length === 1) break;
        }
        tipPathsRef.current = tips;
        const sides = tips.map(tipSide);
        trails = sides.map((side) => {
          const trail = new TipTrail(trailStyle(side, darkRef.current));
          floor.add(trail.group);
          return trail;
        });
        trailsRef.current = trails;
        onTrailSides(sides);

        jointsRef.current = new Map(
          joints
            .filter((j) => !j.mimic && !isLocked(j))
            .map((j) => [
              j.path.slice(j.path.lastIndexOf("/") + 1),
              { path: j.path, revolute: j.kind === "revolute" },
            ]),
        );
        onJointsLoaded([...jointsRef.current.keys()]);
        pendingFitRef.current = true;
        pendingFitFramesRef.current = 0;
        pendingFitSinceRef.current = performance.now();
        setModelVersion((v) => v + 1);
        invalidate();
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("Error loading the robot model:", err);
        setError(String(err));
      });
    return () => {
      cancelled = true;
      for (const trail of trails) trail.dispose();
      trailsRef.current = [];
      if (model) {
        scene.remove(model.root);
        model.dispose();
      }
      modelRef.current = null;
      tipPathsRef.current = [];
    };
  }, [
    robot,
    usdUrl,
    scale,
    scene,
    floor,
    onJointsLoaded,
    onTrailSides,
    invalidate,
  ]);

  /// The tool points' path through the whole episode: the model posed at every frame, in slices so
  /// the page stays responsive. The frame loop puts the current pose back before every render.
  useEffect(() => {
    const model = modelRef.current;
    const tips = tipPathsRef.current;
    const trails = trailsRef.current;
    const joints = jointsRef.current;
    if (!model || tips.length === 0 || totalFrames === 0 || joints.size === 0)
      return;
    for (const trail of trails) trail.setSamples(null);
    pathReadyRef.current = false;
    const samples = tips.map(() =>
      new Float32Array(totalFrames * 3).fill(Number.NaN),
    );
    const at = new THREE.Vector3();
    let next = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = () => {
      const started = performance.now();
      for (; next < totalFrames; next++) {
        if (performance.now() - started > PATH_SLICE_MS) {
          timer = setTimeout(work, 0);
          return;
        }
        const pose = poseAt(next);
        try {
          applyPose(model, joints, pose, scale);
        } catch {
          continue;
        }
        /// Into the floor's frame, which the frame loop moves to where the floor is now.
        const [bx, by] = pose.base;
        tips.forEach((tip, t) => {
          const matrix = model.getWorldMatrix(tip);
          if (!matrix) return;
          at.setFromMatrixPosition(matrix);
          samples[t].set(
            [at.x + bx * scale, at.y, at.z - by * scale],
            next * 3,
          );
        });
      }
      trails.forEach((trail, t) => trail.setSamples(samples[t]));
      pathReadyRef.current = true;
      invalidate();
    };
    timer = setTimeout(work, 0);
    return () => clearTimeout(timer);
  }, [modelVersion, poseAt, totalFrames, scale, invalidate]);

  useFrame((state) => {
    const model = modelRef.current;
    if (!model) return;

    applyPose(
      model,
      jointsRef.current,
      { joints: jointValues, base: basePose },
      scale,
    );

    /// Where the grid is: the floor, seen from the robot.
    floor.position.set(-basePose[0] * scale, 0, basePose[1] * scale);

    if (pendingFitRef.current) {
      pendingFitFramesRef.current++;
      const posed =
        Object.keys(jointValues).length > 0 ||
        pendingFitFramesRef.current > MAX_FIT_WAIT_FRAMES;
      const pathsSettled =
        pathReadyRef.current ||
        trailsRef.current.length === 0 ||
        performance.now() - pendingFitSinceRef.current > MAX_PATH_WAIT_MS;
      if (posed && pathsSettled) {
        pendingFitRef.current = false;
        const paths = new THREE.Box3();
        const box = new THREE.Box3();
        for (const trail of trailsRef.current) paths.union(trail.bounds(box));
        // Where the paths are now: the floor's frame, moved to where the floor is.
        if (!paths.isEmpty()) paths.translate(floor.position);
        fitCameraToRobot(model.root, state.camera, state.controls, paths);
      }
    }
    /// The fit wait counts rendered frames and time: keep rendering until it is done.
    if (pendingFitRef.current) state.invalidate();

    for (const trail of trailsRef.current) {
      trail.update({
        frame,
        tailFrames: TRAIL_SECONDS * fps,
        contextFrames: TRAIL_CONTEXT_SECONDS * fps,
        shadowHeight: TRAIL_SHADOW_HEIGHT * scale,
        mode: trailMode,
        width: size.width,
        height: size.height,
        pixelRatio: viewport.dpr,
      });
    }
  });

  // Loading state is rendered by the outer overlay (via modelLoading) so we
  // don't show two stacked spinners. The error state still surfaces inline
  // since the overlay doesn't have an error path.
  if (error)
    return (
      <Html center>
        <span className="text-red-400">Failed to load the 3D model</span>
      </Html>
    );
  return null;
}

// ─── Playback ticker ───
function PlaybackDriver({
  playing,
  fps,
  totalFrames,
  frameRef,
  setFrame,
}: {
  playing: boolean;
  fps: number;
  totalFrames: number;
  frameRef: React.MutableRefObject<number>;
  setFrame: React.Dispatch<React.SetStateAction<number>>;
}) {
  const elapsed = useRef(0);
  const last = useRef(0);
  useEffect(() => {
    if (!playing) return;
    let raf: number;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const now = performance.now();
      const dt = (now - last.current) / 1000;
      last.current = now;
      if (dt > 0 && dt < 0.5) {
        elapsed.current += dt;
        const fd = Math.floor(elapsed.current * fps);
        if (fd > 0) {
          elapsed.current -= fd / fps;
          frameRef.current = (frameRef.current + fd) % totalFrames;
          setFrame(frameRef.current);
        }
      }
    };
    last.current = performance.now();
    elapsed.current = 0;
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, fps, totalFrames, frameRef, setFrame]);
  return null;
}

// IBL: procedural studio softboxes give mesh highlights somewhere to bounce.
// Not preset="studio": drei downloads that 1.6 MB HDR from raw.githack.com and
// suspends the canvas until it arrives. Module scope keeps the element's
// identity across ReplayViewer renders (one per playback frame): drei re-captures
// the cube map and three re-runs PMREM whenever Environment's children change.
const STUDIO_ENVIRONMENT = (
  <Environment resolution={256} background={false}>
    <Lightformer
      form="rect"
      intensity={5}
      position={[0, 5, 0]}
      rotation-x={Math.PI / 2}
      scale={[10, 10, 1]}
    />
    <Lightformer
      form="rect"
      intensity={3}
      position={[-5, 1.5, -1]}
      rotation-y={Math.PI / 2}
      scale={[10, 2, 1]}
    />
    <Lightformer
      form="rect"
      intensity={3}
      position={[5, 1.5, -1]}
      rotation-y={-Math.PI / 2}
      scale={[10, 2, 1]}
    />
    <Lightformer
      form="rect"
      intensity={2.5}
      position={[0, 1.5, 5]}
      rotation-y={Math.PI}
      scale={[10, 3, 1]}
    />
  </Environment>
);

// ═══════════════════════════════════════
// ─── Main 3D Replay viewer ───
// ═══════════════════════════════════════
export default function ReplayViewer({
  data,
  org,
  dataset,
  episodeChangerRef,
  playToggleRef,
}: {
  data: EpisodeData;
  org?: string;
  dataset?: string;
  episodeChangerRef?: React.RefObject<((ep: number) => void) | undefined>;
  playToggleRef?: React.RefObject<(() => void) | undefined>;
}) {
  const { datasetInfo } = data;
  const fps = datasetInfo.fps || 30;
  /// Three.js needs real colours, so the scene reads the theme instead of CSS variables.
  const dark = useTheme() === "dark";
  const robotConfig = useMemo(
    () =>
      getRobotConfig(
        datasetInfo.robot_type,
        Object.keys(data.flatChartData[0] ?? {}),
      ),
    [datasetInfo.robot_type, data.flatChartData],
  );
  const { robot, usdUrl, scale, restHeight } = robotConfig;
  const isAsimov = robot === "asimov";
  const isHumanoid = robot === "g1" || isAsimov;
  const isOpenArm = robot === "openarm";
  const repoId = org && dataset ? `${org}/${dataset}` : null;
  const datasetInfoRef = useRef<{
    version: string;
    info: DatasetMetadata;
  } | null>(null);

  const ensureDatasetInfo = useCallback(async () => {
    if (!repoId) return null;
    if (datasetInfoRef.current) return datasetInfoRef.current;
    const { version, info } = await getDatasetVersionAndInfo(repoId);
    const payload = { version, info: info as unknown as DatasetMetadata };
    datasetInfoRef.current = payload;
    return payload;
  }, [repoId]);

  // Episode selection & chart data
  const [selectedEpisode, setSelectedEpisode] = useState(data.episodeId);
  const [chartData, setChartData] = useState(data.flatChartData);
  const [episodeLoading, setEpisodeLoading] = useState(false);
  const chartDataCache = useRef<Record<number, Record<string, number>[]>>({
    [data.episodeId]: data.flatChartData,
  });
  /// A slower load for an earlier pick must not overwrite the episode picked since.
  const latestEpisodeRef = useRef(data.episodeId);

  const handleEpisodeChange = useCallback(
    (epId: number) => {
      latestEpisodeRef.current = epId;
      setSelectedEpisode(epId);
      setFrame(0);
      frameRef.current = 0;
      setPlaying(false);

      if (chartDataCache.current[epId]) {
        setChartData(chartDataCache.current[epId]);
        setEpisodeLoading(false);
        return;
      }

      if (!repoId) return;
      setEpisodeLoading(true);
      ensureDatasetInfo()
        .then((payload) => {
          if (!payload) return null;
          return loadEpisodeFlatChartData(
            repoId,
            payload.version,
            payload.info,
            epId,
          );
        })
        .then((result) => {
          if (!result) return;
          chartDataCache.current[epId] = result;
          if (latestEpisodeRef.current === epId) setChartData(result);
        })
        .catch((err) => console.error("Failed to load episode:", err))
        .finally(() => {
          if (latestEpisodeRef.current === epId) setEpisodeLoading(false);
        });
    },
    [ensureDatasetInfo, repoId],
  );

  useEffect(() => {
    if (episodeChangerRef) episodeChangerRef.current = handleEpisodeChange;
  }, [episodeChangerRef, handleEpisodeChange]);

  const replayData = useMemo(
    () => (isAsimov ? chartData.map(asimovReplayRow) : chartData),
    [chartData, isAsimov],
  );
  const totalFrames = replayData.length;
  const planarPoses = useMemo(
    () => (isAsimov ? asimovPlanarPoses(chartData, fps, restHeight) : null),
    [isAsimov, chartData, fps, restHeight],
  );

  // The model's joint names
  const [jointNames, setJointNames] = useState<string[]>([]);
  const onJointsLoaded = useCallback(
    (names: string[]) => setJointNames(names),
    [],
  );

  // Feature groups
  const columnGroups = useMemo(() => {
    if (totalFrames === 0) return {};
    return groupColumnsByPrefix(Object.keys(replayData[0]));
  }, [replayData, totalFrames]);

  const groupNames = useMemo(() => Object.keys(columnGroups), [columnGroups]);
  const defaultGroup = useMemo(
    () =>
      groupNames.find((g) => g.toLowerCase().includes("state")) ??
      groupNames.find((g) => g.toLowerCase().includes("action")) ??
      groupNames[0] ??
      "",
    [groupNames],
  );

  const [selectedGroup, setSelectedGroup] = useState(defaultGroup);
  const [armUnits, setArmUnits] = useState(() => new Map<string, AngleUnit>());
  const armUnit = robot === "so101" ? armUnits.get(selectedGroup) : undefined;
  useEffect(() => setSelectedGroup(defaultGroup), [defaultGroup]);
  const selectedColumns = useMemo(
    () => columnGroups[selectedGroup] ?? [],
    [columnGroups, selectedGroup],
  );
  const selectedColumnSet = useMemo(
    () => new Set(selectedColumns),
    [selectedColumns],
  );

  // Joint mapping
  const autoMapping = useMemo(
    () => autoMatchJoints(jointNames, selectedColumns),
    [jointNames, selectedColumns],
  );
  const [mapping, setMapping] = useState<Record<string, string>>(autoMapping);
  useEffect(() => setMapping(autoMapping), [autoMapping]);
  const basePoseColumns = useMemo(
    () => findBasePoseColumns(selectedColumns),
    [selectedColumns],
  );

  // Trail
  const [trailMode, setTrailModeState] = useState<TrailMode>(readTrailMode);
  const setTrailMode = useCallback((mode: TrailMode) => {
    setTrailModeState(mode);
    try {
      localStorage.setItem(TRAIL_MODE_KEY, mode);
    } catch {
      // Storage blocked: the choice lasts for this visit.
    }
  }, []);
  const [trailSides, setTrailSides] = useState<("left" | "right" | null)[]>([]);
  const [showMapping, setShowMapping] = useState(false);

  // Playback
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const frameRef = useRef(0);

  const handleFrameChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const f = parseInt(e.target.value);
      setFrame(f);
      frameRef.current = f;
    },
    [],
  );

  // The model downloads async from the Hub. Until its joints are reported
  // back, playback/scrub inputs would drive an empty scene, so we gate
  // interactions (and pause if already playing).
  const modelLoading = jointNames.length === 0;

  useEffect(() => {
    if (modelLoading) setPlaying(false);
  }, [modelLoading]);

  const handlePlayPause = useCallback(() => {
    if (modelLoading) return;
    setPlaying((prev) => {
      if (!prev) frameRef.current = frame;
      return !prev;
    });
  }, [frame, modelLoading]);

  useEffect(() => {
    if (playToggleRef) playToggleRef.current = handlePlayPause;
  }, [playToggleRef, handlePlayPause]);

  // Auto-detect gripper column range for linear mapping to 0-0.044m
  const gripperRanges = useMemo(() => {
    const ranges: Record<string, { min: number; max: number }> = {};
    for (const jn of jointNames) {
      if (!jn.toLowerCase().includes("finger_joint1")) continue;
      const col = mapping[jn];
      if (!col) continue;
      let min = Infinity,
        max = -Infinity;
      for (const row of replayData) {
        const v = row[col];
        if (typeof v === "number") {
          if (v < min) min = v;
          if (v > max) max = v;
        }
      }
      if (min < max) ranges[jn] = { min, max };
    }
    return ranges;
  }, [replayData, mapping, jointNames]);

  /// The unit the episode's joint angles are in, from the largest value they take anywhere in it.
  const angleUnit = useMemo<AngleUnit>(() => {
    if (isAsimov) return "radians";
    let maxAbs = 0;
    for (const jn of jointNames) {
      const col = mapping[jn];
      if (!col || isSpecialJoint(jn)) continue;
      for (const row of replayData) {
        const v = Math.abs(row[col]);
        if (Number.isFinite(v) && v > maxAbs) maxAbs = v;
      }
    }
    return detectAngleUnit(maxAbs);
  }, [replayData, jointNames, mapping, isAsimov]);

  /// The pose at any frame: the scene shows the current one, and works out the trail's path
  /// from all of them.
  const poseAt = useCallback(
    (index: number): FramePose => {
      const joints: Record<string, number> = {};
      if (totalFrames === 0)
        return { joints, base: [0, 0, restHeight, 0, 0, 0, 1] };
      const row = replayData[Math.min(Math.max(0, index), totalFrames - 1)];

      for (const jn of jointNames) {
        const col = mapping[jn];
        /// The model refuses a value that isn't a finite number.
        if (!col || !Number.isFinite(row[col])) continue;
        const raw = row[col];

        if (jn.toLowerCase().includes("finger_joint1")) {
          // Map gripper range → 0-0.044m using auto-detected min/max
          const range = gripperRanges[jn];
          if (range) {
            const t = (raw - range.min) / (range.max - range.min);
            joints[jn] = t * 0.044;
          } else {
            joints[jn] = (raw / 100) * 0.044; // fallback: assume 0-100
          }
        } else if (INSPIRE_JOINT.test(jn)) {
          joints[jn] = inspireJointValue(jn, raw);
        } else if (BRAINCO_JOINT.test(jn)) {
          /// The whole-body datasets' `finger_N` record the hand's closure, not one minus it.
          joints[jn] = braincoJointValue(
            jn,
            /finger_\d+$/.test(col) ? 1 - raw : raw,
          );
        } else if (jn.includes("_dex1_finger_joint_")) {
          joints[jn] =
            DEX1_FINGER_CLOSED +
            (raw / DEX1_MOTOR_TRAVEL) * (DEX1_FINGER_OPEN - DEX1_FINGER_CLOSED);
        } else {
          // Mapping resets after a source change; an old column must not use the new source's unit.
          const override = selectedColumnSet.has(col) ? armUnit : undefined;
          joints[jn] = toRadians(raw, so101ReplayUnit(angleUnit, override, jn));
        }
      }

      if (!basePoseColumns && planarPoses)
        return {
          joints,
          base: planarPoses[Math.min(Math.max(0, index), totalFrames - 1)],
        };
      if (!basePoseColumns)
        return { joints, base: [0, 0, restHeight, 0, 0, 0, 1] };
      const base = basePoseColumns.map((c) => row[c]);
      /// Some whole-body episodes record no height: 0 throughout.
      if (base[2] === 0) base[2] = restHeight;
      return { joints, base };
    },
    [
      angleUnit,
      armUnit,
      basePoseColumns,
      planarPoses,
      replayData,
      gripperRanges,
      jointNames,
      mapping,
      restHeight,
      selectedColumnSet,
      totalFrames,
    ],
  );

  const pose = useMemo(() => poseAt(frame), [poseAt, frame]);
  const jointValues = pose.joints;
  const basePose = pose.base;

  if (data.flatChartData.length === 0) {
    return (
      <div className="text-fg-muted p-8 text-center">
        No trajectory data available.
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      {isAsimov && (
        <p className="px-4 py-2 text-xs text-fg-muted">
          {planarPoses
            ? "Estimated ground path from recorded velocity commands; actual travel may differ. Joint motion uses measured state."
            : "Joint replay in place: complete velocity commands and timing are unavailable."}
        </p>
      )}
      {/* 3D Viewport */}
      <div className="flex-1 min-h-0 bg-[var(--surface-0)] rounded-lg overflow-hidden border border-line relative">
        {(episodeLoading || modelLoading) && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-[var(--bg)]/80">
            {modelLoading ? (
              <RobotLoader
                robot={robot}
                caption={datasetInfo.robot_type ?? undefined}
              />
            ) : (
              <span className="text-fg text-lg animate-pulse">
                Loading episode {selectedEpisode}…
              </span>
            )}
          </div>
        )}
        {/* Which colour is which arm, when there are two. */}
        {trailMode !== "off" && trailSides.filter(Boolean).length > 1 && (
          <ul
            className="pointer-events-none absolute left-3 top-3 z-[5] flex gap-3 rounded-md bg-[var(--surface-0)]/80 px-2 py-1 text-[11px] text-fg-muted backdrop-blur-sm"
            aria-label="Trail colours"
          >
            {trailSides.map((side, i) =>
              side ? (
                <li key={i} className="flex items-center gap-1.5">
                  <span
                    className="h-0.5 w-3.5 rounded-full"
                    style={{
                      background: `#${trailStyle(side, dark).color.getHexString()}`,
                    }}
                  />
                  {side === "left" ? "Left" : "Right"}{" "}
                  {isHumanoid ? "hand" : "arm"}
                </li>
              ) : null,
            )}
          </ul>
        )}
        <Canvas
          shadows
          frameloop="demand"
          camera={{
            position: isHumanoid
              ? [1.5, 1.0, 1.5]
              : isOpenArm
                ? [0.95 * scale, 0.8 * scale, 0.95 * scale]
                : [0.3 * scale, 0.25 * scale, 0.3 * scale],
            fov: 45,
            near: 0.01,
            far: 100,
          }}
          gl={{
            toneMapping: THREE.ACESFilmicToneMapping,
            toneMappingExposure: 0.9,
          }}
        >
          <color attach="background" args={[dark ? "#141c2e" : "#f3f4f6"]} />
          {STUDIO_ENVIRONMENT}
          {/* 3-point studio rig — key is the only shadow caster */}
          <ambientLight intensity={0.12} />
          <directionalLight
            color="#fff2e3"
            position={[3, 5, 3]}
            intensity={1.0}
            castShadow
            shadow-mapSize-width={2048}
            shadow-mapSize-height={2048}
            shadow-camera-near={0.1}
            shadow-camera-far={15}
            shadow-camera-left={-3}
            shadow-camera-right={3}
            shadow-camera-top={3}
            shadow-camera-bottom={-3}
            shadow-bias={-0.0005}
          />
          <directionalLight
            color="#bfd9ff"
            position={[-4, 2, -2]}
            intensity={0.25}
          />
          <directionalLight
            color="#ffffff"
            position={[0, 3, -4]}
            intensity={0.4}
          />
          {/* Ground-shadow catcher — invisible plane receives key-light shadow */}
          <mesh
            rotation={[-Math.PI / 2, 0, 0]}
            position={[0, 0.001, 0]}
            receiveShadow
          >
            <planeGeometry args={[10, 10]} />
            <shadowMaterial opacity={0.35} />
          </mesh>
          <RobotScene
            robot={robot}
            usdUrl={usdUrl}
            jointValues={jointValues}
            basePose={basePose}
            onJointsLoaded={onJointsLoaded}
            onTrailSides={setTrailSides}
            poseAt={poseAt}
            totalFrames={totalFrames}
            frame={frame}
            fps={fps}
            trailMode={trailMode}
            dark={dark}
            scale={scale}
          />
          <Grid
            args={[10, 10]}
            cellSize={isHumanoid ? 0.5 : 0.2}
            cellThickness={0.5}
            cellColor={dark ? "#334155" : "#d1d5db"}
            sectionSize={isHumanoid ? 2 : 1}
            sectionThickness={1}
            sectionColor={dark ? "#475569" : "#9ca3af"}
            fadeDistance={isHumanoid ? 20 : 10}
            infiniteGrid={basePoseColumns !== null || planarPoses !== null}
            position={[-basePose[0] * scale, 0, basePose[1] * scale]}
          />
          <OrbitControls
            makeDefault
            target={isHumanoid ? [0, 0.5, 0] : [0, 0.8, 0]}
          />
          <PlaybackDriver
            playing={playing}
            fps={fps}
            totalFrames={totalFrames}
            frameRef={frameRef}
            setFrame={setFrame}
          />
        </Canvas>
      </div>

      {/* Controls */}
      <div className="bg-[var(--surface-1)]/90 border-t border-line p-3 space-y-3 shrink-0">
        <ReplayPlaybackBar
          frame={frame}
          totalFrames={totalFrames}
          fps={fps}
          playing={playing}
          onPlayPause={handlePlayPause}
          trailMode={trailMode}
          onTrailModeChange={setTrailMode}
          onFrameChange={handleFrameChange}
          disabled={modelLoading}
        />

        {/* Collapsible joint mapping */}
        <button
          onClick={() => setShowMapping((v) => !v)}
          className="flex items-center gap-1.5 text-xs text-fg-muted hover:text-fg transition-colors"
        >
          <span
            className={`transition-transform ${showMapping ? "rotate-90" : ""}`}
          >
            ▶
          </span>
          Joint Mapping
          <span className="text-fg-faint">
            ({Object.keys(mapping).filter((k) => mapping[k]).length}/
            {jointNames.length} mapped)
          </span>
        </button>

        {showMapping && (
          <div className="flex flex-col lg:flex-row gap-3 lg:gap-4 lg:items-start">
            <div className="space-y-1 shrink-0">
              <label className="text-xs text-fg-muted">Data source</label>
              <div className="flex gap-1 flex-wrap">
                {groupNames.map((name) => (
                  <button
                    key={name}
                    onClick={() => setSelectedGroup(name)}
                    className={`btn ${selectedGroup === name ? "btn-active" : ""}`}
                  >
                    {name}
                  </button>
                ))}
              </div>
              {robot === "so101" && selectedGroup && (
                <label className="block text-xs text-fg-muted">
                  Arm angle units
                  <select
                    value={armUnit ?? "auto"}
                    onChange={(event) => {
                      const unit = event.target.value as AngleUnit | "auto";
                      setArmUnits((previous) => {
                        const next = new Map(previous);
                        if (unit === "auto") next.delete(selectedGroup);
                        else next.set(selectedGroup, unit);
                        return next;
                      });
                    }}
                    className="ml-2 bg-[var(--surface-0)] text-fg text-xs rounded px-1 py-0.5 border border-line"
                  >
                    <option value="auto">Auto</option>
                    <option value="degrees">Degrees</option>
                    <option value="radians">Radians</option>
                    <option value="ticks">Servo ticks</option>
                  </select>
                </label>
              )}
            </div>

            <div className="flex-1 overflow-x-auto max-h-48 overflow-y-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-[var(--surface-1)]">
                  <tr className="text-fg-faint">
                    <th className="text-left font-normal px-1">Joint</th>
                    <th className="text-left font-normal px-1">→</th>
                    <th className="text-left font-normal px-1">
                      {isAsimov ? "Replay Column (radians)" : "Dataset Column"}
                    </th>
                    <th className="text-right font-normal px-1">Value</th>
                  </tr>
                </thead>
                <tbody>
                  {jointNames.map((jointName) => (
                    <tr key={jointName} className="border-t border-line">
                      <td className="px-1 py-0.5 text-fg-soft font-mono">
                        {jointName}
                      </td>
                      <td className="px-1 text-fg-faint">→</td>
                      <td className="px-1 py-0.5">
                        <select
                          value={mapping[jointName] ?? ""}
                          onChange={(e) =>
                            setMapping((m) => ({
                              ...m,
                              [jointName]: e.target.value,
                            }))
                          }
                          className="bg-[var(--surface-0)] text-fg text-xs rounded px-1 py-0.5 border border-line w-full max-w-[200px]"
                        >
                          <option value="">-- unmapped --</option>
                          {selectedColumns.map((col) => {
                            const label = col.split(SERIES_DELIM).pop() ?? col;
                            return (
                              <option key={col} value={col}>
                                {label}
                              </option>
                            );
                          })}
                        </select>
                      </td>
                      <td className="px-1 py-0.5 text-right tabular-nums text-fg-muted font-mono">
                        {jointValues[jointName] !== undefined
                          ? jointValues[jointName].toFixed(3)
                          : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
