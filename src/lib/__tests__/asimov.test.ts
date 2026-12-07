import { describe, expect, test } from "bun:test";
import { parquetReadObjects } from "hyparquet";
import { asimovReplayRow, isAsimovRobot } from "../asimov";
import { hasRobotModel } from "../so101-robot";
import info from "./fixtures/asimov/info.json";

const state = (name: string) => `observation.state | ${name}`;

describe("Asimov replay", () => {
  test("recognizes the recorded type without claiming the 27-DoF model", () => {
    for (const type of ["asimov", "Asimov_1", "asimov_1_25dof"]) {
      expect(isAsimovRobot(type)).toBe(true);
      expect(hasRobotModel(type)).toBe(true);
    }
    for (const type of [null, "", "g1", "asimov_1_27dof"])
      expect(isAsimovRobot(type)).toBe(false);
    for (const type of ["so101", "openarm", "unitree_g1"])
      expect(hasRobotModel(type)).toBe(true);
  });

  test("decouples both ankles, retaining radian units and motor signs", () => {
    const row = {
      [state("L_Ankle_A.pos")]: 0.364,
      [state("L_Ankle_B.pos")]: -0.444,
      [state("R_Ankle_A.pos")]: -0.17,
      [state("R_Ankle_B.pos")]: 0.234,
      [state("L_Shoulder_Pitch.pos")]: -0.25,
      [state("R_Elbow.pos")]: -0.4,
      [state("Neck_Yaw.pos")]: 0.3,
      "action | x.vel": 0.3,
      [state("imu.quat.w")]: 1,
    };
    const before = { ...row };
    const out = asimovReplayRow(row);
    expect(out[state("left_ankle_pitch_joint")]).toBeCloseTo(0.2);
    expect(out[state("left_ankle_roll_joint")]).toBeCloseTo(0.05);
    expect(out[state("right_ankle_pitch_joint")]).toBeCloseTo(-0.1);
    expect(out[state("right_ankle_roll_joint")]).toBeCloseTo(-0.04);
    expect(out[state("left_shoulder_pitch_joint")]).toBe(-0.25);
    expect(out[state("right_elbow_joint")]).toBe(-0.4);
    expect(out[state("neck_yaw_joint")]).toBe(0.3);
    expect(out["action | x.vel"]).toBe(0.3);
    expect(out[state("imu.quat.w")]).toBe(1);
    expect(row).toEqual(before);
    expect(out).not.toHaveProperty(state("L_Ankle_A.pos"));
  });

  test("does not mix feature groups or invent missing ankle readings", () => {
    const out = asimovReplayRow({
      [state("L_Ankle_A.pos")]: 0.4,
      "action | L_Ankle_B.pos": -0.4,
    });
    expect(Object.keys(out).some((k) => k.endsWith("ankle_pitch_joint"))).toBe(
      false,
    );
    for (const invalid of [NaN, Infinity, -Infinity]) {
      const bad = asimovReplayRow({
        [state("L_Ankle_A.pos")]: invalid,
        [state("L_Ankle_B.pos")]: 0,
      });
      expect(Number.isNaN(bad[state("left_ankle_pitch_joint")])).toBe(true);
      expect(Number.isNaN(bad[state("left_ankle_roll_joint")])).toBe(true);
    }
  });

  test("replays all 900 frames of the public hardware recording", async () => {
    const file = await Bun.file(
      new URL("./fixtures/asimov/episode-0.parquet", import.meta.url),
    ).arrayBuffer();
    const rows = await parquetReadObjects({ file });
    expect(rows).toHaveLength(900);
    expect(info.robot_type).toBe("asimov");
    expect(info.features["observation.images.front"].dtype).toBe("video");
    const jointNames = new Set<string>();
    let movingFrames = 0;
    let previous: Record<string, number> | undefined;
    for (const frame of rows) {
      const raw: Record<string, number> = {};
      info.features["observation.state"].names.forEach((name, i) => {
        raw[state(name)] = frame["observation.state"][i];
      });
      info.features.action.names.forEach((name, i) => {
        raw[`action | ${name}`] = frame.action[i];
      });
      const replay = asimovReplayRow(raw);
      const joints = Object.keys(replay).filter((k) => k.endsWith("_joint"));
      expect(joints).toHaveLength(25);
      for (const key of joints) {
        jointNames.add(key);
        expect(Number.isFinite(replay[key])).toBe(true);
      }
      for (const side of ["L", "R"]) {
        const prefix = side === "L" ? "left" : "right";
        const p = replay[state(`${prefix}_ankle_pitch_joint`)];
        const r = replay[state(`${prefix}_ankle_roll_joint`)];
        expect(2.02 * p - 0.8 * r).toBeCloseTo(
          raw[state(`${side}_Ankle_A.pos`)],
          6,
        );
        expect(-2.02 * p - 0.8 * r).toBeCloseTo(
          raw[state(`${side}_Ankle_B.pos`)],
          6,
        );
      }
      if (
        previous &&
        joints.some((k) => Math.abs(replay[k] - previous![k]) > 1e-4)
      )
        movingFrames++;
      previous = replay;
      expect(
        Object.keys(replay).filter((k) => k.startsWith("action |")),
      ).toHaveLength(3);
    }
    expect(jointNames.size).toBe(25);
    expect(movingFrames).toBeGreaterThan(100);
  });
});
