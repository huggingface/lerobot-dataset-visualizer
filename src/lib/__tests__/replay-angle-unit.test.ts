import { describe, expect, test } from "bun:test";
import { so101ReplayUnit } from "../replay-angle-unit";

describe("SO-101 replay angle override", () => {
  test("an explicit degrees choice does not depend on the episode's auto guess", () => {
    expect(so101ReplayUnit("radians", "degrees", "shoulder_pan")).toBe(
      "degrees",
    );
    expect(so101ReplayUnit("degrees", "degrees", "shoulder_pan")).toBe(
      "degrees",
    );
  });

  test("Auto leaves each prior guess unchanged", () => {
    for (const auto of ["radians", "degrees", "ticks"] as const) {
      expect(so101ReplayUnit(auto, undefined, "elbow_flex")).toBe(auto);
    }
  });

  test("explicit radians and ticks apply only to arm joints, not the gripper", () => {
    expect(so101ReplayUnit("degrees", "radians", "wrist_roll")).toBe("radians");
    expect(so101ReplayUnit("degrees", "ticks", "wrist_flex")).toBe("ticks");
    expect(so101ReplayUnit("radians", "degrees", "gripper")).toBe("radians");
    expect(so101ReplayUnit("ticks", "degrees", "unknown")).toBe("ticks");
  });
});
