import { router } from "../../trpc.js";
import { artifactsRouter } from "./artifacts.js";
import { branchesRouter } from "./branches.js";
import { conflictsRouter } from "./conflicts.js";
import { teamSyncRouter } from "./team-sync.js";
import { historyRouter } from "./history.js";
import { labelsRouter } from "./labels.js";
import { opsRouter } from "./ops.js";
import { pendingRouter } from "./pending.js";
import { syncRouter } from "./sync.js";
import { worktreesRouter } from "./worktrees.js";

export const workspacesRouter = router({
  artifacts: artifactsRouter,
  branches: branchesRouter,
  conflicts: conflictsRouter,
  teamSync: teamSyncRouter,
  history: historyRouter,
  labels: labelsRouter,
  ops: opsRouter,
  pending: pendingRouter,
  sync: syncRouter,
  worktrees: worktreesRouter,
});
