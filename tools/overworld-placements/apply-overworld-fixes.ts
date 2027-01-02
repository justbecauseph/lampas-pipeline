#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface IntCoords {
  x: number;
  y: number;
  z: number;
}

export interface FloatCoords {
  x: number;
  y: number;
  z: number;
}

export interface MissingCheckpointFix {
  index: number;
  townId: string;
  town: string;
  tier: string;
  proposed: IntCoords;
  separationBlocks: number;
  floorBlock: string;
  replacedBlock: string;
}

export interface ReceptionistRelocationFix {
  index: number;
  townId: string;
  town: string;
  current: FloatCoords;
  currentFloor: string;
  dyVsMedian: number;
  proposed: FloatCoords;
  proposedFloor: string;
  checkpointSeparationBlocks: number;
  yaw: number;
  reason: string;
}

export interface InvalidStandBlockFix {
  index: number;
  townId: string;
  town: string;
  current: FloatCoords;
  currentFloor: string;
  recordedFloor: string;
  proposedFloorBlock: IntCoords & { block: string };
  yaw: number;
  reason: string;
}

export interface YawDriftFix {
  index: number;
  townId: string;
  town: string;
  current: FloatCoords;
  csvYaw: number;
  liveYaw: number;
  deltaDeg: number;
}

export interface OverworldPlacementManifest {
  sourceRecord: string;
  auditDate: string;
  dimension: string;
  worldId: string;
  contentRevision: string;
  missingCheckpoints: MissingCheckpointFix[];
  receptionistRelocations: ReceptionistRelocationFix[];
  invalidStandBlockReceptionists: InvalidStandBlockFix[];
  yawDrifts: YawDriftFix[];
}

export interface ChunkCoord {
  cx: number;
  cz: number;
}

export interface BatchOperation {
  kind: "checkpoint" | "receptionist_relocation" | "invalid_stand_block" | "yaw_drift";
  index: number;
  town: string;
  chunks: ChunkCoord[];
  applyCommand: string;
  verifyCommand: string;
  rollbackCommand: string;
}

export interface ChunkBatch {
  batchIndex: number;
  chunks: ChunkCoord[];
  forceloadQueryCommands: string[];
  forceloadAddCommands: string[];
  operations: BatchOperation[];
  applyCommands: string[];
  verificationCommands: string[];
  forceloadRemoveCommands: string[];
  rollbackCommands: string[];
  postApplyWaitMs: number;
}

export interface ExecutionPlan {
  summary: {
    missingCheckpoints: number;
    receptionistRelocations: number;
    invalidStandBlockReceptionists: number;
    yawDrifts: number;
    totalOperations: number;
    uniqueChunks: number;
    batchCount: number;
  };
  batches: ChunkBatch[];
  applyCommands: string[];
  verificationCommands: string[];
  rollbackCommands: string[];
  finalCommand: string;
}

export interface CliOptions {
  manifestPath: string;
  dryRun: boolean;
  apply: boolean;
  confirmLive: boolean;
  rconHost?: string;
  rconPort: number;
  batchSize: number;
}

export const DEFAULT_MANIFEST_PATH = resolve(import.meta.dir, "placements-2026-12-14.json");

export const POST_APPLY_WAIT_MS = 250;

export function loadPlacementManifest(
  manifestPath: string = DEFAULT_MANIFEST_PATH,
): OverworldPlacementManifest {
  const raw = readFileSync(manifestPath, "utf8");
  return JSON.parse(raw) as OverworldPlacementManifest;
}

export function blockToChunk(coord: number): number {
  return Math.floor(coord / 16);
}

function fmtNum(n: number): string {
  return Number.isInteger(n) ? `${n}` : `${n}`;
}

export function receptionistSelector(
  coords: FloatCoords,
  yRotationBounds?: { min: number; max: number },
): string {
  const parts = [
    `type=haruhi:npc`,
    `nbt={profile:"lampas:guild/receptionist"}`,
    `x=${fmtNum(coords.x)}`,
    `y=${fmtNum(coords.y)}`,
    `z=${fmtNum(coords.z)}`,
    `distance=..2`,
  ];
  if (yRotationBounds) {
    parts.push(`y_rotation=${fmtNum(yRotationBounds.min)}..${fmtNum(yRotationBounds.max)}`);
  }
  parts.push(`limit=1`);
  return `@e[${parts.join(",")}]`;
}

function yawBounds(yaw: number, toleranceDeg: number = 1): { min: number; max: number } {
  const min = Math.max(-180, Number((yaw - toleranceDeg).toFixed(2)));
  const max = Math.min(180, Number((yaw + toleranceDeg).toFixed(2)));
  return { min, max };
}

function dedupeChunks(chunks: ChunkCoord[]): ChunkCoord[] {
  const map = new Map<string, ChunkCoord>();
  for (const c of chunks) {
    map.set(`${c.cx},${c.cz}`, c);
  }
  return Array.from(map.values()).sort((a, b) => (a.cx !== b.cx ? a.cx - b.cx : a.cz - b.cz));
}

export function buildExecutionPlan(
  manifest: OverworldPlacementManifest,
  batchSize: number = 16,
): ExecutionPlan {
  const dim = manifest.dimension;
  const operations: BatchOperation[] = [];

  const chunkOf = (x: number, z: number): ChunkCoord => ({
    cx: blockToChunk(Math.floor(x)),
    cz: blockToChunk(Math.floor(z)),
  });

  // 1. Missing Checkpoints (4)
  for (const cp of manifest.missingCheckpoints) {
    operations.push({
      kind: "checkpoint",
      index: cp.index,
      town: cp.town,
      chunks: [chunkOf(cp.proposed.x, cp.proposed.z)],
      applyCommand: `execute in ${dim} run setblock ${cp.proposed.x} ${cp.proposed.y} ${cp.proposed.z} lampas:checkpoint`,
      verifyCommand: `execute in ${dim} if block ${cp.proposed.x} ${cp.proposed.y} ${cp.proposed.z} lampas:checkpoint`,
      rollbackCommand: `execute in ${dim} run setblock ${cp.proposed.x} ${cp.proposed.y} ${cp.proposed.z} ${cp.replacedBlock}`,
    });
  }

  // 2. Off-walkable-ground Receptionists (91)
  for (const rec of manifest.receptionistRelocations) {
    const curSel = receptionistSelector(rec.current);
    const propSel = receptionistSelector(rec.proposed);
    operations.push({
      kind: "receptionist_relocation",
      index: rec.index,
      town: rec.town,
      chunks: dedupeChunks([
        chunkOf(rec.current.x, rec.current.z),
        chunkOf(rec.proposed.x, rec.proposed.z),
      ]),
      applyCommand: `execute in ${dim} run tp ${curSel} ${fmtNum(rec.proposed.x)} ${fmtNum(rec.proposed.y)} ${fmtNum(rec.proposed.z)} ${fmtNum(rec.yaw)} 0`,
      verifyCommand: `execute in ${dim} if entity ${propSel}`,
      rollbackCommand: `execute in ${dim} run tp ${propSel} ${fmtNum(rec.current.x)} ${fmtNum(rec.current.y)} ${fmtNum(rec.current.z)} ${fmtNum(rec.yaw)} 0`,
    });
  }

  // 3. Invalid standing block Receptionist (#658)
  for (const inv of manifest.invalidStandBlockReceptionists) {
    const fb = inv.proposedFloorBlock;
    operations.push({
      kind: "invalid_stand_block",
      index: inv.index,
      town: inv.town,
      chunks: [chunkOf(fb.x, fb.z)],
      applyCommand: `execute in ${dim} run setblock ${fb.x} ${fb.y} ${fb.z} ${fb.block}`,
      verifyCommand: `execute in ${dim} if block ${fb.x} ${fb.y} ${fb.z} ${fb.block}`,
      rollbackCommand: `execute in ${dim} run setblock ${fb.x} ${fb.y} ${fb.z} ${inv.currentFloor}`,
    });
  }

  // 4. Yaw drifts > 1 degree (14)
  for (const yaw of manifest.yawDrifts) {
    const curSel = receptionistSelector(yaw.current);
    const verifiedSel = receptionistSelector(yaw.current, yawBounds(yaw.csvYaw, 1));
    operations.push({
      kind: "yaw_drift",
      index: yaw.index,
      town: yaw.town,
      chunks: [chunkOf(yaw.current.x, yaw.current.z)],
      applyCommand: `execute in ${dim} run tp ${curSel} ${fmtNum(yaw.current.x)} ${fmtNum(yaw.current.y)} ${fmtNum(yaw.current.z)} ${fmtNum(yaw.csvYaw)} 0`,
      verifyCommand: `execute in ${dim} if entity ${verifiedSel}`,
      rollbackCommand: `execute in ${dim} run tp ${curSel} ${fmtNum(yaw.current.x)} ${fmtNum(yaw.current.y)} ${fmtNum(yaw.current.z)} ${fmtNum(yaw.liveYaw)} 0`,
    });
  }

  // Pack operations strictly into batches of at most `safeBatchSize` unique chunks
  const safeBatchSize = Math.max(2, batchSize);
  const batches: ChunkBatch[] = [];
  let currentOps: BatchOperation[] = [];
  let currentChunkMap = new Map<string, ChunkCoord>();

  const flushBatch = () => {
    if (currentOps.length === 0) return;
    const chunks = dedupeChunks(Array.from(currentChunkMap.values()));
    batches.push({
      batchIndex: batches.length + 1,
      chunks,
      forceloadQueryCommands: chunks.map(
        (c) => `execute in ${dim} run forceload query ${c.cx * 16} ${c.cz * 16}`,
      ),
      forceloadAddCommands: chunks.map(
        (c) => `execute in ${dim} run forceload add ${c.cx * 16} ${c.cz * 16}`,
      ),
      operations: currentOps,
      applyCommands: currentOps.map((op) => op.applyCommand),
      verificationCommands: currentOps.map((op) => op.verifyCommand),
      forceloadRemoveCommands: chunks.map(
        (c) => `execute in ${dim} run forceload remove ${c.cx * 16} ${c.cz * 16}`,
      ),
      rollbackCommands: currentOps.map((op) => op.rollbackCommand),
      postApplyWaitMs: POST_APPLY_WAIT_MS,
    });
    currentOps = [];
    currentChunkMap = new Map<string, ChunkCoord>();
  };

  for (const op of operations) {
    let addedChunks = 0;
    for (const c of op.chunks) {
      if (!currentChunkMap.has(`${c.cx},${c.cz}`)) {
        addedChunks++;
      }
    }
    if (currentOps.length > 0 && currentChunkMap.size + addedChunks > safeBatchSize) {
      flushBatch();
    }
    currentOps.push(op);
    for (const c of op.chunks) {
      currentChunkMap.set(`${c.cx},${c.cz}`, c);
    }
  }
  flushBatch();

  const allUniqueChunks = dedupeChunks(batches.flatMap((b) => b.chunks));

  return {
    summary: {
      missingCheckpoints: manifest.missingCheckpoints.length,
      receptionistRelocations: manifest.receptionistRelocations.length,
      invalidStandBlockReceptionists: manifest.invalidStandBlockReceptionists.length,
      yawDrifts: manifest.yawDrifts.length,
      totalOperations: operations.length,
      uniqueChunks: allUniqueChunks.length,
      batchCount: batches.length,
    },
    batches,
    applyCommands: operations.map((op) => op.applyCommand),
    verificationCommands: operations.map((op) => op.verifyCommand),
    rollbackCommands: operations.map((op) => op.rollbackCommand),
    finalCommand: "save-all flush",
  };
}

export function formatDryRunReport(
  manifest: OverworldPlacementManifest,
  plan: ExecutionPlan,
): string {
  const lines: string[] = [
    "=== Overworld Placement Fix Plan (DRY RUN — NO LIVE CHANGES) ===",
    `Source record:    ${manifest.sourceRecord} (${manifest.auditDate})`,
    `Content revision: ${manifest.contentRevision}`,
    `Dimension:        ${manifest.dimension}`,
    "",
    "--- Summary Counts ---",
    `Missing Checkpoints:               ${plan.summary.missingCheckpoints}`,
    `Off-Walkable-Ground Receptionists: ${plan.summary.receptionistRelocations}`,
    `Invalid-Stand-Block Receptionists: ${plan.summary.invalidStandBlockReceptionists}`,
    `Yaw Drifts (> 1 deg):              ${plan.summary.yawDrifts}`,
    `Total RCON Apply Operations:       ${plan.summary.totalOperations}`,
    `Unique Chunks / Batches:           ${plan.summary.uniqueChunks} chunks in ${plan.summary.batchCount} batches (max 16 chunks/batch)`,
    "",
    "--- Per-Batch Execution Plan ---",
  ];

  for (const batch of plan.batches) {
    lines.push(
      `Batch ${batch.batchIndex}/${plan.batches.length} (${batch.chunks.length} chunks, ${batch.operations.length} operations):`,
      "  1. Query existing force-loaded chunks (skip already force-loaded):",
      ...batch.forceloadQueryCommands.map((c) => `     ${c}`),
      "  2. Force-load newly required chunks:",
      ...batch.forceloadAddCommands.map((c) => `     ${c}`),
      "  3. Wait/poll until chunks and entity .mca regions are loaded",
      "  4. Apply setblock/tp operations:",
      ...batch.applyCommands.map((c) => `     ${c}`),
      `  5. Wait >= ${batch.postApplyWaitMs} ms (>= 5 ticks so NpcEntity.tick() updates data/haruhi/npc_locations.dat)`,
      '  6. Verify via RCON (expect "Test passed", no global chat broadcast):',
      ...batch.verificationCommands.map((c) => `     ${c}`),
      "  7. Remove force-load only for chunks newly added in step 2:",
      ...batch.forceloadRemoveCommands.map((c) => `     ${c}`),
      "",
    );
  }

  lines.push(
    "--- Final Flush ---",
    `  ${plan.finalCommand}`,
    "",
    "--- Rollback Plan ---",
    ...plan.rollbackCommands.map((c) => `  ${c}`),
  );

  return lines.join("\n");
}

export function parseCliArgs(argv: string[]): CliOptions {
  let manifestPath = DEFAULT_MANIFEST_PATH;
  let apply = false;
  let confirmLive = false;
  let rconHost: string | undefined;
  let rconPort = 25575;
  let batchSize = 16;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      apply = false;
    } else if (arg === "--apply") {
      apply = true;
    } else if (arg === "--confirm-live") {
      confirmLive = true;
    } else if (arg === "--rcon-host" && argv[i + 1]) {
      rconHost = argv[++i];
    } else if (arg === "--rcon-port" && argv[i + 1]) {
      rconPort = Number(argv[++i]);
    } else if (arg === "--manifest" && argv[i + 1]) {
      manifestPath = resolve(argv[++i]);
    } else if (arg === "--batch-size" && argv[i + 1]) {
      batchSize = Number(argv[++i]);
    }
  }

  return {
    manifestPath,
    dryRun: !apply,
    apply,
    confirmLive,
    rconHost,
    rconPort,
    batchSize,
  };
}

export function validateLiveExecutionGuard(opts: CliOptions): string | null {
  if (!opts.apply) {
    return null;
  }
  if (!opts.confirmLive) {
    return "Refusing live execution: --apply requires --confirm-live.";
  }
  if (!opts.rconHost || opts.rconHost.trim().length === 0) {
    return "Refusing live execution: --apply requires --rcon-host <host>.";
  }
  return null;
}

export function runCli(argv: string[]): { exitCode: number; output: string } {
  const opts = parseCliArgs(argv);
  const guardError = validateLiveExecutionGuard(opts);
  if (guardError) {
    return { exitCode: 2, output: guardError };
  }
  const manifest = loadPlacementManifest(opts.manifestPath);
  const plan = buildExecutionPlan(manifest, opts.batchSize);

  if (opts.dryRun) {
    return { exitCode: 0, output: formatDryRunReport(manifest, plan) };
  }

  return {
    exitCode: 2,
    output: `Live RCON transport is intentionally disabled in this script; run the reviewed per-batch commands (${plan.batches.length} batches, ending with "${plan.finalCommand}") from --dry-run against ${opts.rconHost}:${opts.rconPort} during an approved maintenance window.`,
  };
}

if (import.meta.main) {
  const res = runCli(process.argv.slice(2));
  if (res.exitCode !== 0) {
    console.error(res.output);
  } else {
    console.log(res.output);
  }
  process.exit(res.exitCode);
}
