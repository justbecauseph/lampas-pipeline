import { describe, expect, test } from "bun:test";
import {
  buildExecutionPlan,
  DEFAULT_MANIFEST_PATH,
  formatDryRunReport,
  loadPlacementManifest,
  parseCliArgs,
  POST_APPLY_WAIT_MS,
  receptionistSelector,
  runCli,
  validateLiveExecutionGuard,
} from "./apply-overworld-fixes";

describe("overworld-placements 2026-12-14 manifest & dry-run planner", () => {
  test("manifest contains all 4 missing checkpoints, 91 off-walkable-ground receptionists, #658 on cobblestone, and 14 yaw drifts", () => {
    const manifest = loadPlacementManifest(DEFAULT_MANIFEST_PATH);

    expect(manifest.auditDate).toBe("2026-12-14");
    expect(manifest.dimension).toBe("minecraft:overworld");
    expect(manifest.missingCheckpoints).toHaveLength(4);
    expect(manifest.missingCheckpoints.map((c) => c.index)).toEqual([475, 960, 941, 873]);

    expect(manifest.receptionistRelocations).toHaveLength(91);
    expect(manifest.invalidStandBlockReceptionists).toHaveLength(1);
    expect(manifest.invalidStandBlockReceptionists[0]?.index).toBe(658);
    expect(manifest.invalidStandBlockReceptionists[0]?.proposedFloorBlock.block).toBe(
      "minecraft:cobblestone",
    );

    expect(manifest.yawDrifts).toHaveLength(14);
    expect(manifest.yawDrifts.every((y) => y.deltaDeg > 1)).toBe(true);
  });

  test("receptionistSelector uses haruhi:npc with lampas:guild/receptionist profile and optional y_rotation bounds", () => {
    const base = receptionistSelector({ x: 10.5, y: 64, z: -20.5 });
    expect(base).toBe(
      '@e[type=haruhi:npc,nbt={profile:"lampas:guild/receptionist"},x=10.5,y=64,z=-20.5,distance=..2,limit=1]',
    );

    const withYaw = receptionistSelector({ x: 10.5, y: 64, z: -20.5 }, { min: -28.8, max: -26.8 });
    expect(withYaw).toBe(
      '@e[type=haruhi:npc,nbt={profile:"lampas:guild/receptionist"},x=10.5,y=64,z=-20.5,distance=..2,y_rotation=-28.8..-26.8,limit=1]',
    );
  });

  test("defaults to --dry-run and refuses live execution without --confirm-live and --rcon-host", () => {
    expect(parseCliArgs([]).dryRun).toBe(true);
    expect(parseCliArgs(["--apply"]).dryRun).toBe(false);

    expect(validateLiveExecutionGuard(parseCliArgs(["--apply"]))).toContain("--confirm-live");
    expect(validateLiveExecutionGuard(parseCliArgs(["--apply", "--confirm-live"]))).toContain(
      "--rcon-host",
    );
    expect(
      validateLiveExecutionGuard(
        parseCliArgs(["--apply", "--confirm-live", "--rcon-host", "127.0.0.1"]),
      ),
    ).toBeNull();

    const blocked = runCli(["--apply"]);
    expect(blocked.exitCode).toBe(2);
  });

  test("dry-run groups operations strictly per 16-chunk batch with forceload query/add/remove, 250ms wait, silent RCON verification, and save-all flush", () => {
    const manifest = loadPlacementManifest(DEFAULT_MANIFEST_PATH);
    const plan = buildExecutionPlan(manifest, 16);

    expect(plan.summary.missingCheckpoints).toBe(4);
    expect(plan.summary.receptionistRelocations).toBe(91);
    expect(plan.summary.invalidStandBlockReceptionists).toBe(1);
    expect(plan.summary.yawDrifts).toBe(14);
    expect(plan.summary.totalOperations).toBe(4 + 91 + 1 + 14);
    expect(plan.applyCommands).toHaveLength(110);
    expect(plan.verificationCommands).toHaveLength(110);
    expect(plan.rollbackCommands).toHaveLength(110);
    expect(plan.finalCommand).toBe("save-all flush");

    // Every batch stays within 16 chunks and includes query/add/remove + >= 250ms wait
    expect(plan.batches.length).toBeGreaterThan(0);
    for (const batch of plan.batches) {
      expect(batch.chunks.length).toBeLessThanOrEqual(16);
      expect(batch.forceloadQueryCommands).toHaveLength(batch.chunks.length);
      expect(batch.forceloadAddCommands).toHaveLength(batch.chunks.length);
      expect(batch.forceloadRemoveCommands).toHaveLength(batch.chunks.length);
      expect(batch.postApplyWaitMs).toBeGreaterThanOrEqual(POST_APPLY_WAIT_MS);
    }

    // No global `run say` broadcast in verification commands; yaw verifications include y_rotation
    expect(plan.verificationCommands.some((c) => c.includes("run say"))).toBe(false);
    expect(plan.verificationCommands.filter((c) => c.includes("y_rotation="))).toHaveLength(14);
    expect(
      plan.applyCommands.some((c) =>
        c.includes('type=haruhi:npc,nbt={profile:"lampas:guild/receptionist"}'),
      ),
    ).toBe(true);
    expect(
      plan.applyCommands.some((c) => c.includes("setblock 2317 65 15735 minecraft:cobblestone")),
    ).toBe(true);

    const res = runCli([]);
    expect(res.exitCode).toBe(0);
    expect(res.output).toContain("DRY RUN");
    expect(res.output).toContain("forceload query");
    expect(res.output).toContain("forceload add");
    expect(res.output).toContain("forceload remove");
    expect(res.output).toContain("Wait >= 250 ms");
    expect(res.output).toContain("save-all flush");
    expect(res.output).not.toContain("run say");
    expect(formatDryRunReport(manifest, plan)).toBe(res.output);
  });
});
