#pragma once

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cstdio>
#include <filesystem>
#include <iomanip>
#include <iostream>
#include <random>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <io.h>
#include <windows.h>
#else
#include <sys/ioctl.h>
#include <unistd.h>
#endif

#include "daemon_client.hpp"
#include "ephemeral_daemon.hpp"
#include "terminal_menu.hpp"
#include "types.hpp"
#include "version.hpp"
#include "workspace.hpp"

namespace checkpoint {
namespace fs = std::filesystem;

// ─── Color helpers (ANSI escape codes) ───────────────────────────

namespace color {
inline std::string reset() { return "\033[0m"; }
inline std::string bold() { return "\033[1m"; }
inline std::string dim() { return "\033[2m"; }
inline std::string red() { return "\033[31m"; }
inline std::string green() { return "\033[32m"; }
inline std::string yellow() { return "\033[33m"; }
inline std::string blue() { return "\033[34m"; }
inline std::string magenta() { return "\033[35m"; }
inline std::string cyan() { return "\033[36m"; }
inline std::string white() { return "\033[37m"; }

inline std::string statusColor(FileStatus status) {
  switch (status) {
    case FileStatus::Local:
      return red();
    case FileStatus::Deleted:
      return red();
    case FileStatus::Renamed:
      return yellow();
    case FileStatus::ChangedNotCheckedOut:
      return yellow();
    case FileStatus::ChangedCheckedOut:
      return green();
    case FileStatus::NotChangedCheckedOut:
      return cyan();
    case FileStatus::Conflicted:
      return red() + bold();
    case FileStatus::MergeConflict:
      return red() + bold();
    default:
      return dim();
  }
}
}  // namespace color

// ─── Helper: get workspace context ───────────────────────────────

struct WorkspaceContext {
  DaemonClient client;
  WorkspaceConfig workspace;
  fs::path root;
};

inline WorkspaceContext getWorkspaceContext() {
  fs::path cwd = fs::current_path();
  fs::path root = findWorkspaceRoot(cwd);
  WorkspaceConfig ws = readWorkspaceConfig(root);

  // Resolve to the resident daemon, or transparently spawn/reuse an ephemeral
  // one scoped to this workspace (headless / daemonless mode).
  std::string baseUrl = resolveDaemonBaseUrl(root);
  DaemonClient client(baseUrl);

  return {std::move(client), std::move(ws), root};
}

// ─── Helper: get terminal width ──────────────────────────────────

inline int getTerminalWidth() {
#ifdef _WIN32
  CONSOLE_SCREEN_BUFFER_INFO csbi;
  if (GetConsoleScreenBufferInfo(GetStdHandle(STD_OUTPUT_HANDLE), &csbi)) {
    return csbi.srWindow.Right - csbi.srWindow.Left + 1;
  }
#else
  struct winsize w;
  if (ioctl(STDOUT_FILENO, TIOCGWINSZ, &w) == 0) {
    return w.ws_col;
  }
#endif
  return 80;
}

// ─── Helper: format seconds as human-readable duration ───────────

inline std::string formatDuration(int seconds) {
  if (seconds < 60) return std::to_string(seconds) + "s";
  int m = seconds / 60;
  int s = seconds % 60;
  if (m < 60) return std::to_string(m) + "m " + std::to_string(s) + "s";
  int h = m / 60;
  m = m % 60;
  return std::to_string(h) + "h " + std::to_string(m) + "m";
}

// ─── Helper: render progress bar ─────────────────────────────────

inline void renderProgressBar(
    uint32_t done,
    uint32_t total,
    std::chrono::steady_clock::time_point stepStart) {
  if (total == 0) return;

  double fraction = static_cast<double>(done) / total;
  int percent = static_cast<int>(fraction * 100);

  // Calculate ETA
  auto now = std::chrono::steady_clock::now();
  double elapsed =
      std::chrono::duration<double>(now - stepStart).count();
  std::string eta;
  if (done > 0 && done < total) {
    double remaining = elapsed * (total - done) / done;
    eta = " ETA: " + formatDuration(static_cast<int>(remaining + 0.5));
  }

  // Build the bar: "  [████████░░░░░░░░] 50% ETA: 12s"
  int termWidth = getTerminalWidth();
  std::string prefix = "  [";
  std::string suffix = "] " + std::to_string(percent) + "%" + eta;
  int barWidth = termWidth - static_cast<int>(prefix.size() + suffix.size()) - 1;
  if (barWidth < 10) barWidth = 10;

  int filled = static_cast<int>(fraction * barWidth);
  if (filled > barWidth) filled = barWidth;

  std::string bar(filled, '#');
  bar += std::string(barWidth - filled, '-');

  std::cout << "\r" << color::dim() << prefix << color::reset()
            << color::green() << bar.substr(0, filled) << color::reset()
            << color::dim() << bar.substr(filled) << suffix
            << color::reset() << std::flush;
}

// ─── Helper: poll a background job until complete ────────────────

struct JobResult {
  std::string status;     // "completed" or "failed"
  nlohmann::json result;  // the job's result; may be set when failed too
  std::string error;      // present when failed
};

inline JobResult pollJob(DaemonClient& client, const std::string& jobId,
                         bool showProgress = true) {
  std::string lastStep;
  uint32_t lastDone = 0;
  auto stepStart = std::chrono::steady_clock::now();
  bool hadProgress = false;

  // The daemon runs the job on its single Node event loop, which can be blocked
  // for a while by heavy synchronous work (e.g. writing workspace state for
  // 100k+ files), during which its HTTP port stops answering. A getStatus poll
  // that times out then does NOT mean the job failed; the daemon is just busy.
  // Tolerate transient unreachability for a generous window before giving up.
  auto lastContact = std::chrono::steady_clock::now();
  const double kMaxUnreachableSeconds = 600.0;

  while (true) {
    nlohmann::json job;
    try {
      nlohmann::json input = {{"jobId", jobId}};
      job = client.query("jobs.getStatus", input);
      lastContact = std::chrono::steady_clock::now();
    } catch (const std::exception&) {
      double unreachable =
          std::chrono::duration<double>(
              std::chrono::steady_clock::now() - lastContact)
              .count();
      if (unreachable > kMaxUnreachableSeconds) {
        throw;  // daemon unreachable too long, treat as a real failure
      }
      // Busy/blocked daemon: wait and retry rather than aborting the job.
      std::this_thread::sleep_for(std::chrono::milliseconds(1000));
      continue;
    }

    std::string status = job.value("status", "");
    std::string currentStep = (job.contains("currentStep") && job["currentStep"].is_string())
                                  ? job["currentStep"].get<std::string>()
                                  : "";

    if (showProgress && !currentStep.empty() && currentStep != lastStep) {
      if (hadProgress) {
        // Clear the progress line and move to next line
        renderProgressBar(1, 1, stepStart);
        std::cout << std::endl;
        hadProgress = false;
      }
      std::cout << color::dim() << "  " << currentStep << color::reset()
                << std::endl;
      lastStep = currentStep;
      lastDone = 0;
      stepStart = std::chrono::steady_clock::now();
    }

    // Read progress fields
    uint32_t progressTotal = 0;
    uint32_t progressDone = 0;
    if (job.contains("progress") && job["progress"].is_object()) {
      progressTotal = job["progress"].value("total", (uint32_t)0);
      progressDone = job["progress"].value("done", (uint32_t)0);
    }

    if (showProgress && progressTotal > 0 && progressDone != lastDone) {
      lastDone = progressDone;
      hadProgress = true;
      renderProgressBar(progressDone, progressTotal, stepStart);
    }

    if (status == "completed") {
      if (hadProgress) {
        renderProgressBar(1, 1, stepStart);
        std::cout << std::endl;
      }
      return {status, job.value("result", nlohmann::json(nullptr)), ""};
    }
    if (status == "failed") {
      if (hadProgress) std::cout << std::endl;
      std::string errMsg = (job.contains("error") && job["error"].is_string())
                               ? job["error"].get<std::string>()
                               : "Unknown error";
      // A failed job can still carry detail, such as the linked repos a pull
      // needs confirmation for.
      return {status, job.value("result", nlohmann::json(nullptr)), errMsg};
    }

    // Poll less aggressively when not rendering a progress bar.
    std::this_thread::sleep_for(
        std::chrono::milliseconds(showProgress ? 500 : 1000));
  }
}

// ─── Helpers: pending changelists ────────────────────────────────

inline PendingChangelistState fetchPendingChangelists(
    DaemonClient& client, const WorkspaceConfig& ws) {
  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
  };
  PendingChangelistState state;
  auto result = client.query("workspaces.pending.listChangelists", input);
  if (result.is_object()) from_json(result, state);
  return state;
}

inline std::string firstLine(const std::string& text) {
  auto newline = text.find_first_of("\r\n");
  return newline == std::string::npos ? text : text.substr(0, newline);
}

/** Parses a pending changelist id, accepting a leading '#' ("#3"). */
inline bool parseChangelistId(const std::string& text, int& id) {
  std::string digits = (!text.empty() && text[0] == '#') ? text.substr(1) : text;
  if (digits.empty() ||
      !std::all_of(digits.begin(), digits.end(),
                   [](unsigned char c) { return std::isdigit(c) != 0; })) {
    return false;
  }
  try {
    id = std::stoi(digits);
  } catch (...) {
    return false;
  }
  return id > 0;
}

// ═════════════════════════════════════════════════════════════════
//  VERSION CHECK: verify CLI ↔ Daemon compatibility
// ═════════════════════════════════════════════════════════════════

/**
 * Checks the CLI's daemon_api against the connected daemon's min_daemon_api.
 * Returns 0 if compatible, 1 if incompatible (hard block).
 *
 * The CLI is bundled with the daemon, so in production this check trivially
 * passes, both sides come from the same versions.json at build time. The
 * check exists for dev installs that may have mismatched binaries and for
 * the (separately distributed) Unreal plugin scenario at the API contract
 * level.
 */
inline int checkDaemonVersion() {
  // Best-effort only: check against a resident daemon if one is running. In
  // daemonless mode there is nothing to check against (the CLI ships with its
  // matching daemon bundle), so skip without spawning anything.
  std::string baseUrl = tryResidentBaseUrl();
  if (baseUrl.empty()) return 0;
  DaemonClient client(baseUrl);

  try {
    auto result = client.query("version.check");
    if (result.is_null() || !result.is_object()) {
      return 0;  // can't check, allow operation
    }

    int minDaemonApi = result.value("minDaemonApi", 0);
    if (minDaemonApi > 0 && DAEMON_API < minDaemonApi) {
      std::cerr << color::red() << color::bold()
                << "error: " << color::reset() << color::red()
                << "CLI daemon_api " << DAEMON_API
                << " is below the daemon's min_daemon_api " << minDaemonApi
                << ". Please upgrade to continue." << color::reset()
                << std::endl;
      return 1;
    }
  } catch (...) {
    // If we can't reach the daemon for version check, don't block the user.
    // The command itself will fail with a connection error if daemon is down.
  }

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  UPDATE BANNER: surface "update available" from the daemon
// ═════════════════════════════════════════════════════════════════

/**
 * Print a one-line "update available" banner to stderr if the daemon's
 * updater reports an update is available. Silent on any error, banner is
 * informational and must never block the calling command. Called from
 * `cmdStatus` so we don't spam every CLI invocation.
 */
inline void printUpdateBannerIfAvailable() {
  try {
    // Only meaningful for a resident daemon; never spawn one just for a banner.
    std::string baseUrl = tryResidentBaseUrl();
    if (baseUrl.empty()) return;
    DaemonClient client(baseUrl);

    auto result = client.query("updater.getStatus");
    if (!result.is_object()) return;
    if (!result.value("updateAvailable", false)) return;

    std::string current = result.value("currentVersion", "?");
    std::string latest = result.value("latestVersion", "?");
    std::cerr << color::yellow() << color::bold()
              << "⚠ Checkpoint update available: " << color::reset()
              << color::yellow() << current << " → " << latest
              << color::reset() << std::endl;
    std::cerr << color::dim() << "  Run `chk update install` to upgrade."
              << color::reset() << std::endl;
    std::cerr << std::endl;
  } catch (...) {
    // Daemon unreachable or unexpected payload, skip silently.
  }
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: status
// ═════════════════════════════════════════════════════════════════

inline int cmdStatus() {
  printUpdateBannerIfAvailable();

  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
  };

  auto result = client.query("workspaces.pending.refresh", input);

  if (result.is_null()) {
    std::cout << "No pending changes." << std::endl;
    return 0;
  }

  PendingChanges pending;
  from_json(result, pending);

  PendingChangelistState changelists;
  try {
    changelists = fetchPendingChangelists(client, ws);
  } catch (...) {
    // Without the grouping every staged file shows in its branch default.
  }

  // Also get sync status
  nlohmann::json syncInput = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"forceRefresh", false},
  };

  SyncStatus syncStatus;
  try {
    auto syncResult = client.query("workspaces.sync.getSyncStatus", syncInput);
    if (!syncResult.is_null()) {
      from_json(syncResult, syncStatus);
    }
  } catch (...) {
    // Sync status may fail if workspace is not yet synced
  }

  // Print header
  std::cout << color::bold() << "On " << color::cyan() << ws.domainBranchName
            << color::reset();
  if (!ws.activeBranches.empty()) {
    std::cout << color::dim() << " with ";
    for (size_t i = 0; i < ws.activeBranches.size(); ++i) {
      if (i > 0) std::cout << ", ";
      std::cout << color::reset() << color::cyan() << ws.activeBranches[i]
                << color::reset() << color::dim();
    }
    std::cout << " overlaid" << color::reset();
  }
  std::cout << std::endl;
  std::cout << color::dim() << "Workspace: " << ws.workspaceName
            << " (" << ws.id << ")" << color::reset() << std::endl;

  if (!syncStatus.missingBranch.empty()) {
    std::cout << color::yellow() << syncStatus.missingMessage << color::reset()
              << std::endl;
    std::cout << color::dim() << "  (use \"chk switch "
              << syncStatus.missingSwitchTo << "\" to keep syncing)"
              << color::reset() << std::endl;
  } else if (!syncStatus.upToDate && syncStatus.changelistsBehind > 0) {
    std::cout << color::yellow() << "Your workspace is "
              << syncStatus.changelistsBehind << " changelist(s) behind remote."
              << color::reset() << std::endl;
    std::cout << color::dim() << "  (use \"chk pull\" to sync)"
              << color::reset() << std::endl;
  }

  if (!syncStatus.watcherMessage.empty()) {
    std::cout << color::yellow() << syncStatus.watcherMessage << color::reset()
              << std::endl;
    for (const auto& line : syncStatus.watcherFix) {
      std::cout << "  " << line << std::endl;
    }
  }

  // Workspaces nested in this one (Team Sync nested linked repos) never show
  // their files here; say where their pending work is instead.
  try {
    auto nested = client.query("workspaces.pending.nestedWorkspaces", input);
    if (nested.is_array()) {
      for (auto& n : nested) {
        if (!n.contains("pendingCount") || !n["pendingCount"].is_number()) continue;
        int count = n["pendingCount"].get<int>();
        if (count <= 0) continue;
        std::cout << color::yellow() << "Nested workspace "
                  << n.value("path", std::string()) << " has " << count
                  << " pending change(s)." << color::reset() << std::endl;
        std::cout << color::dim() << "  (run \"chk status\" in that folder)"
                  << color::reset() << std::endl;
      }
    }
  } catch (...) {
    // An older daemon has no such endpoint.
  }

  std::cout << std::endl;

  if (pending.files.empty() && changelists.changelists.empty()) {
    std::cout << "No pending changes." << std::endl;
    return 0;
  }

  // Staged-ness and branch attribution both come from the daemon now, so a
  // single refresh is enough. Staged files group by the changelist they will
  // be submitted as: their branch's default one, or a numbered one.
  using Entries = std::vector<std::pair<std::string, FileStatus>>;
  std::map<std::string, Entries> defaults;
  std::map<int, Entries> numbered;
  Entries unstaged;
  size_t stagedCount = 0;

  for (auto& cl : changelists.changelists) numbered[cl.id];

  for (auto& [path, file] : pending.files) {
    auto status = static_cast<FileStatus>(file.status);
    // A link is printed as `ls -l` does, so it does not pass for a plain file.
    std::string shown =
        file.isLink ? path + " -> " + (file.linkTarget.empty() ? "?" : file.linkTarget)
                    : path;
    if (file.staged) {
      int id = changelistOf(path, file, changelists, ws.domainBranchName);
      if (id != 0) {
        numbered[id].push_back({shown, status});
      } else {
        defaults[destinedBranch(file, ws.domainBranchName)].push_back(
            {shown, status});
      }
      stagedCount++;
    } else {
      unstaged.push_back({shown, status});
    }
  }

  // Only staged files are printed here. A staged untracked file is a new file
  // going in, so it shows as an add rather than as untracked.
  auto printEntries = [](const Entries& entries) {
    for (auto& [path, status] : entries) {
      bool isNew = status == FileStatus::Local;
      std::cout << "  "
                << (isNew ? color::green() : color::statusColor(status))
                << (isNew ? "+" : fileStatusSymbol(status)) << " " << path
                << color::reset() << std::endl;
    }
  };

  // Print staged changes: each branch default, then each numbered changelist
  if (stagedCount > 0 || !numbered.empty()) {
    std::cout << color::dim() << "  (use \"chk restore --staged <file>\" to unstage,"
              << " \"chk move <file> -b <branch>\" or \"-c <id>\" to restage"
              << " elsewhere)" << color::reset() << std::endl;
    for (auto& [branch, entries] : defaults) {
      std::cout << std::endl;
      std::cout << color::bold() << "Changes to be submitted to "
                << color::cyan() << branch << color::reset()
                << color::bold() << ":" << color::reset() << std::endl;
      auto draft = changelists.defaultDescriptions.find(branch);
      if (draft != changelists.defaultDescriptions.end() &&
          !draft->second.empty()) {
        std::cout << color::dim() << "  " << firstLine(draft->second)
                  << color::reset() << std::endl;
      }
      printEntries(entries);
    }
    for (auto& [id, entries] : numbered) {
      const PendingChangelist* cl = changelists.find(id);
      std::cout << std::endl;
      std::cout << color::bold() << "Pending changelist #" << id << " ("
                << color::cyan() << cl->branchName << color::reset()
                << color::bold() << "):" << color::reset();
      if (!cl->description.empty()) {
        std::cout << " " << firstLine(cl->description);
      }
      std::cout << std::endl;
      if (entries.empty()) {
        std::cout << color::dim() << "  (empty)" << color::reset() << std::endl;
      }
      printEntries(entries);
    }
    std::cout << std::endl;
  }

  // Print unstaged changes
  if (!unstaged.empty()) {
    std::cout << color::bold() << "Changes not staged for submit:" << color::reset() << std::endl;
    std::cout << color::dim() << "  (use \"chk add <file>\" to stage new files)"
              << color::reset() << std::endl;
    std::cout << color::dim() << "  (use \"chk checkout <file>\" to check out controlled files)"
              << color::reset() << std::endl;
    std::cout << std::endl;
    for (auto& [path, status] : unstaged) {
      std::cout << "  " << color::statusColor(status)
                << fileStatusSymbol(status) << " " << path
                << " (" << fileStatusToString(status) << ")"
                << color::reset() << std::endl;
    }
    std::cout << std::endl;
  }

  std::cout << pending.numChanges << " file(s) changed total." << std::endl;

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: add (stage files)
// ═════════════════════════════════════════════════════════════════

inline int cmdAdd(const std::vector<std::string>& files,
                  const std::string& branchName = "",
                  int changelistId = 0) {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  // Resolve file paths relative to workspace root
  std::vector<std::string> resolvedPaths;
  for (auto& file : files) {
    std::string resolved = resolveWorkspacePath(ctx.root, file);
    resolvedPaths.push_back(resolved);
  }

  // Refresh to get current file statuses
  nlohmann::json refreshInput = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
  };
  auto refreshResult = client.query("workspaces.pending.refresh", refreshInput);

  std::vector<std::string> expandedPaths;

  if (!refreshResult.is_null()) {
    PendingChanges pending;
    from_json(refreshResult, pending);

    for (auto& p : resolvedPaths) {
      auto it = pending.files.find(p);
      if (it != pending.files.end()) {
        // Direct match in pending changes
        expandedPaths.push_back(p);
        continue;
      }

      // No direct match, try expanding as a directory prefix.
      // In a partially tracked directory, the daemon expands individual
      // files instead of collapsing it.  Treat the path as a glob to
      // find all pending children.  Fully untracked child directories
      // appear as single Directory/Local entries (no further recursion needed).
      //
      // The workspace root resolves to "." (or "" when passed explicitly);
      // it is never a key in pending.files, and the "./" prefix would match
      // nothing. Use an empty prefix so it matches every pending file, which
      // makes `chk add .` stage the whole (non-ignored) tree.
      std::string prefix = p;
      if (prefix == "." || prefix.empty()) {
        prefix = "";
      } else if (prefix.back() != '/') {
        prefix += '/';
      }

      bool foundChildren = false;
      for (auto& [filePath, fileInfo] : pending.files) {
        if (filePath.compare(0, prefix.size(), prefix) == 0) {
          foundChildren = true;
          expandedPaths.push_back(filePath);
        }
      }

      if (foundChildren) {
        continue;
      }

      // Still no match: the file may live inside a collapsed untracked
      // directory. Stage the path as given and let the daemon resolve it.
      expandedPaths.push_back(p);
    }
  } else {
    expandedPaths = resolvedPaths;
  }

  // Stage via the daemon. This also points each file's claim at the target
  // branch, so staged-ness and destination cannot drift apart.
  if (!expandedPaths.empty()) {
    nlohmann::json stageInput = {
        {"daemonId", ws.daemonId},
        {"workspaceId", ws.id},
        {"paths", expandedPaths},
    };
    if (changelistId != 0) {
      // The changelist's branch is the target, so no branchName goes along.
      stageInput["changelistId"] = changelistId;
    } else if (!branchName.empty()) {
      stageInput["branchName"] = branchName;
    }
    client.mutate("workspaces.pending.stage", stageInput);
  }

  for (auto& path : expandedPaths) {
    std::cout << color::green() << "  + " << path << color::reset() << std::endl;
  }
  std::cout << expandedPaths.size() << " file(s) staged";
  if (changelistId != 0) {
    std::cout << " into pending changelist #" << changelistId;
  } else if (!branchName.empty()) {
    std::cout << " to " << color::cyan() << branchName << color::reset();
  }
  std::cout << "." << std::endl;

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: add --patch (stage individual hunks)
// ═════════════════════════════════════════════════════════════════

/**
 * Interactive per-hunk staging, in the `git add -p` idiom.
 *
 * Only meaningful for mergeable text: a binary has no hunks, which is exactly
 * where claims are exclusive rather than advisory.
 */
inline int cmdAddPatch(const std::string& file, const std::string& branchName) {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  std::string resolved = resolveWorkspacePath(ctx.root, file);

  nlohmann::json hunksInput = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"path", resolved},
  };
  auto result = client.query("workspaces.pending.getHunks", hunksInput);

  if (result.value("isBinary", false)) {
    std::cerr << color::yellow()
              << "Cannot stage hunks of a binary file; stage it whole with "
              << "\"chk add\"." << color::reset() << std::endl;
    return 1;
  }

  auto hunks = result.value("hunks", nlohmann::json::array());
  if (hunks.empty()) {
    std::cout << "No changes to stage in " << resolved << "." << std::endl;
    return 0;
  }

  std::vector<int> selected;
  for (auto& hunk : hunks) {
    int index = hunk.value("index", -1);
    if (index < 0) continue;

    std::cout << std::endl
              << color::bold() << "@@ hunk " << (index + 1) << " of "
              << hunks.size() << " @@" << color::reset() << std::endl;

    for (auto& line : hunk.value("lines", nlohmann::json::array())) {
      std::string text = line.get<std::string>();
      if (!text.empty() && text[0] == '+') {
        std::cout << color::green() << text << color::reset() << std::endl;
      } else if (!text.empty() && text[0] == '-') {
        std::cout << color::red() << text << color::reset() << std::endl;
      } else {
        std::cout << color::dim() << text << color::reset() << std::endl;
      }
    }

    std::cout << "Stage this hunk [y,n,q,a]? " << std::flush;
    std::string answer;
    if (!std::getline(std::cin, answer)) break;

    if (answer == "q") {
      break;
    } else if (answer == "a") {
      for (auto& rest : hunks) {
        int restIndex = rest.value("index", -1);
        if (restIndex >= index) selected.push_back(restIndex);
      }
      break;
    } else if (answer == "y") {
      selected.push_back(index);
    }
  }

  nlohmann::json stageInput = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"path", resolved},
      {"hunkIndices", selected},
  };
  if (!branchName.empty()) {
    stageInput["branchName"] = branchName;
  }

  auto stageResult = client.mutate("workspaces.pending.stageHunks", stageInput);

  if (selected.empty()) {
    std::cout << std::endl << "Nothing staged; " << resolved << " unstaged."
              << std::endl;
  } else {
    std::cout << std::endl
              << color::green() << "Staged " << selected.size() << " of "
              << hunks.size() << " hunk(s) in " << resolved << color::reset();
    if (stageResult.value("partial", false)) {
      std::cout << color::dim() << " (partial)" << color::reset();
    }
    std::cout << std::endl;
  }

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: move (restage files into a different branch or changelist)
// ═════════════════════════════════════════════════════════════════

/**
 * With a branch, restages files into that branch's default changelist. With a
 * changelist id (non-zero), stages them into that numbered changelist, whose
 * branch is the target.
 */
inline int cmdMove(const std::vector<std::string>& files,
                   const std::string& branchName, int changelistId = 0) {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  std::vector<std::string> resolvedPaths;
  for (auto& file : files) {
    resolvedPaths.push_back(resolveWorkspacePath(ctx.root, file));
  }

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"paths", resolvedPaths},
  };

  if (changelistId != 0) {
    input["changelistId"] = changelistId;
    client.mutate("workspaces.pending.stage", input);
  } else {
    input["branchName"] = branchName;
    client.mutate("workspaces.pending.moveToBranch", input);
  }

  for (auto& path : resolvedPaths) {
    std::cout << color::green() << "  > " << path << color::reset() << std::endl;
  }
  std::cout << resolvedPaths.size() << " file(s) moved to ";
  if (changelistId != 0) {
    std::cout << "pending changelist #" << changelistId;
  } else {
    std::cout << color::cyan() << branchName << color::reset();
  }
  std::cout << "." << std::endl;

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: changelist (manage pending changelists)
// ═════════════════════════════════════════════════════════════════

inline int cmdChangelistNew(const std::string& description,
                            const std::string& branchName) {
  auto ctx = getWorkspaceContext();
  auto& ws = ctx.workspace;

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"description", description},
  };
  if (!branchName.empty()) {
    input["branchName"] = branchName;
  }

  auto result =
      ctx.client.mutate("workspaces.pending.createChangelist", input);
  PendingChangelist cl;
  if (result.is_object()) from_json(result, cl);

  std::cout << "Created pending changelist " << color::bold() << "#" << cl.id
            << color::reset() << " for " << color::cyan() << cl.branchName
            << color::reset() << "." << std::endl;
  return 0;
}

inline int cmdChangelistList() {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  nlohmann::json refreshInput = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
  };
  auto refreshResult = client.query("workspaces.pending.refresh", refreshInput);
  PendingChanges pending;
  if (!refreshResult.is_null()) from_json(refreshResult, pending);

  auto changelists = fetchPendingChangelists(client, ws);

  // File counts per changelist, by the same rule submit uses.
  std::map<std::string, size_t> defaultCounts;
  std::map<int, size_t> numberedCounts;
  for (auto& [path, file] : pending.files) {
    if (!file.staged) continue;
    int id = changelistOf(path, file, changelists, ws.domainBranchName);
    if (id != 0) {
      numberedCounts[id]++;
    } else {
      defaultCounts[destinedBranch(file, ws.domainBranchName)]++;
    }
  }
  // A default changelist with only a draft description is still worth showing.
  for (auto& [branch, description] : changelists.defaultDescriptions) {
    if (!description.empty()) defaultCounts[branch];
  }

  if (defaultCounts.empty() && changelists.changelists.empty()) {
    std::cout << "No pending changelists." << std::endl;
    return 0;
  }

  auto printRow = [](const std::string& label, const std::string& branch,
                     size_t count, const std::string& description) {
    std::cout << color::bold() << label << color::reset() << " ("
              << color::cyan() << branch << color::reset() << ") "
              << color::dim() << count << " file(s)" << color::reset();
    if (!description.empty()) {
      std::cout << "  " << firstLine(description);
    }
    std::cout << std::endl;
  };

  for (auto& [branch, count] : defaultCounts) {
    auto draft = changelists.defaultDescriptions.find(branch);
    printRow("default", branch, count,
             draft != changelists.defaultDescriptions.end() ? draft->second
                                                            : "");
  }
  for (auto& cl : changelists.changelists) {
    printRow("#" + std::to_string(cl.id), cl.branchName,
             numberedCounts[cl.id], cl.description);
  }
  return 0;
}

/**
 * Sets the description of a numbered changelist (changelistId non-zero), or of
 * a branch's default changelist (branchName, empty for the domain root).
 */
inline int cmdChangelistEdit(int changelistId, const std::string& branchName,
                             const std::string& description) {
  auto ctx = getWorkspaceContext();
  auto& ws = ctx.workspace;

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"description", description},
  };
  if (changelistId != 0) {
    input["changelistId"] = changelistId;
  } else if (!branchName.empty()) {
    input["branchName"] = branchName;
  }

  ctx.client.mutate("workspaces.pending.setChangelistDescription", input);

  if (changelistId != 0) {
    std::cout << "Updated pending changelist #" << changelistId << "."
              << std::endl;
  } else {
    std::cout << "Updated the default changelist for " << color::cyan()
              << (branchName.empty() ? ws.domainBranchName : branchName)
              << color::reset() << "." << std::endl;
  }
  return 0;
}

inline int cmdChangelistDelete(int changelistId) {
  auto ctx = getWorkspaceContext();
  auto& ws = ctx.workspace;

  // The daemon treats deleting a missing changelist as a no-op; say so here
  // instead of reporting a delete that did nothing.
  auto changelists = fetchPendingChangelists(ctx.client, ws);
  if (!changelists.find(changelistId)) {
    std::cerr << "error: pending changelist #" << changelistId
              << " does not exist." << std::endl;
    return 1;
  }

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"changelistId", changelistId},
  };
  ctx.client.mutate("workspaces.pending.deleteChangelist", input);

  std::cout << "Deleted pending changelist #" << changelistId
            << "; its files stay staged in their branch's default changelist."
            << std::endl;
  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: chmod (+x / -x for the next submit)
// ═════════════════════════════════════════════════════════════════

// Like git's `update-index --chmod`. On Linux and macOS the daemon changes the
// file's mode; Windows has no executable bit, so the daemon keeps the mode
// and sends it with the file's next submit. Either way the file then shows as
// modified until submitted.
inline int cmdChmod(const std::string& mode,
                    const std::vector<std::string>& files) {
  if (mode != "+x" && mode != "-x") {
    std::cerr << "error: chmod takes +x or -x, not \"" << mode << "\"."
              << std::endl;
    return 1;
  }
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  std::vector<std::string> resolvedPaths;
  for (auto& file : files) {
    resolvedPaths.push_back(resolveWorkspacePath(ctx.root, file));
  }

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"paths", resolvedPaths},
      {"executable", mode == "+x"},
  };
  client.mutate("workspaces.pending.setExecutable", input);

  for (auto& path : resolvedPaths) {
    std::cout << color::yellow() << "  " << mode << " " << path
              << color::reset() << std::endl;
  }
  std::cout << resolvedPaths.size() << " file(s) will be submitted "
            << (mode == "+x" ? "executable" : "not executable") << "."
            << std::endl;
  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: restore (unstage files, or revert)
// ═════════════════════════════════════════════════════════════════

inline int cmdRestore(const std::vector<std::string>& files, bool staged) {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  std::vector<std::string> resolvedPaths;
  for (auto& file : files) {
    std::string resolved = resolveWorkspacePath(ctx.root, file);
    resolvedPaths.push_back(resolved);
  }

  if (staged) {
    nlohmann::json unstageInput = {
        {"daemonId", ws.daemonId},
        {"workspaceId", ws.id},
        {"paths", resolvedPaths},
    };
    client.mutate("workspaces.pending.unstage", unstageInput);

    for (auto& path : resolvedPaths) {
      std::cout << color::yellow() << "  - " << path << color::reset() << std::endl;
    }
    std::cout << resolvedPaths.size() << " file(s) unstaged." << std::endl;
  } else {
    // Revert: restore head content + undo checkout
    nlohmann::json input = {
        {"daemonId", ws.daemonId},
        {"workspaceId", ws.id},
        {"filePaths", resolvedPaths},
    };

    auto result = client.mutate("workspaces.pending.revertFiles", input);

    for (auto& path : resolvedPaths) {
      std::cout << color::yellow() << "  ~ " << path << color::reset() << std::endl;
    }
    std::cout << resolvedPaths.size() << " file(s) reverted." << std::endl;
  }

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: submit (push a version)
// ═════════════════════════════════════════════════════════════════

/**
 * Submits a branch's default changelist, or with a non-zero changelistId that
 * numbered pending changelist. An empty message falls back to the
 * changelist's description.
 */
inline int cmdSubmit(std::string message, bool noProgress = false,
                     const std::string& branchName = "",
                     int changelistId = 0) {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  std::string targetBranch =
      branchName.empty() ? ws.domainBranchName : branchName;

  if (changelistId != 0 || message.empty()) {
    auto changelists = fetchPendingChangelists(client, ws);
    std::string description;
    if (changelistId != 0) {
      const PendingChangelist* cl = changelists.find(changelistId);
      if (!cl) {
        std::cerr << "error: pending changelist #" << changelistId
                  << " does not exist." << std::endl;
        return 1;
      }
      targetBranch = cl->branchName;
      description = cl->description;
    } else {
      auto draft = changelists.defaultDescriptions.find(targetBranch);
      if (draft != changelists.defaultDescriptions.end()) {
        description = draft->second;
      }
    }
    if (message.empty()) message = description;
  }

  if (message.empty()) {
    std::cerr << "error: a submit message is required; pass -m or set the "
              << "changelist's description with \"chk changelist edit\"."
              << std::endl;
    return 1;
  }

  // The daemon owns the staged set and derives the file list from it, so
  // there is nothing to compute here. An empty changelist is rejected
  // server-side with a message naming it.
  nlohmann::json submitInput = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"message", message},
      {"noProgress", noProgress},
  };
  if (changelistId != 0) {
    submitInput["changelistId"] = changelistId;
  } else if (!branchName.empty()) {
    submitInput["branchName"] = branchName;
  }

  // Note: submit is a mutation in the daemon API (sends input as POST body)
  auto submitResult = client.mutate("workspaces.pending.submit", submitInput);

  std::string jobId = submitResult.value("jobId", "");
  if (jobId.empty()) {
    std::cerr << "error: No job ID returned from submit." << std::endl;
    return 1;
  }

  std::cout << "Submitting ";
  if (changelistId != 0) {
    std::cout << "pending changelist #" << changelistId;
  } else {
    std::cout << "staged changes";
  }
  std::cout << " to " << color::cyan() << targetBranch << color::reset()
            << "..." << std::endl;

  auto jobResult = pollJob(client, jobId, !noProgress);

  if (jobResult.status == "failed") {
    std::cerr << color::red() << "error: " << jobResult.error
              << color::reset() << std::endl;
    return 1;
  }

  std::cout << color::green() << color::bold()
            << "Successfully submitted." << color::reset() << std::endl;
  std::cout << color::dim() << "Message: " << message << color::reset() << std::endl;

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: pull (sync changes down)
// ═════════════════════════════════════════════════════════════════

inline std::string joinNames(const std::vector<std::string>& names) {
  std::string out;
  for (const auto& name : names) {
    if (!out.empty()) out += ", ";
    out += name;
  }
  return out;
}

/**
 * Team Sync linked repos that a pull of this workspace would move: links in
 * follow-pin mode whose workspace is not at the pin (or is busy, which the
 * pull then reports). Links in manual mode are only mentioned. Empty when the
 * repo has no links, or the daemon can't say (an older daemon, no config).
 */
inline std::vector<std::string> linkedReposBehindPin(
    const DaemonClient& client, const WorkspaceConfig& ws) {
  std::vector<std::string> behind;
  nlohmann::json report;
  try {
    report = client.query("workspaces.teamSync.getLinkedRepos",
                          {{"daemonId", ws.daemonId}, {"workspaceId", ws.id}});
  } catch (...) {
    return behind;
  }
  if (!report.is_object() || !report.contains("links") ||
      !report["links"].is_array()) {
    return behind;
  }
  for (auto& link : report["links"]) {
    std::string repo = link.value("repo", "");
    std::string status = link.value("status", "");
    std::string mode = link.value("mode", "");
    // A nested link with no workspace yet is created by the pull.
    bool toCreate = status == "not-created" && mode == "follow-pin";
    if (repo.empty() ||
        (status != "out-of-date" && status != "busy" && !toCreate)) {
      continue;
    }
    if (mode == "manual") {
      std::cout << "Linked repo " << repo << " is not at its pin (changelist "
                << link.value("pin", 0)
                << "); it is in manual mode, so pull leaves it alone."
                << std::endl;
      continue;
    }
    behind.push_back(repo);
  }
  return behind;
}

inline int cmdPull(bool noProgress = false,
                   std::optional<int> changelist = std::nullopt,
                   std::vector<std::string> confirmLinks = {},
                   bool skipLinks = false) {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  // First check sync status
  nlohmann::json syncInput = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"forceRefresh", true},
  };

  auto syncResult = client.query("workspaces.sync.getSyncStatus", syncInput);
  SyncStatus syncStatus;
  if (!syncResult.is_null()) {
    from_json(syncResult, syncStatus);
  }

  // The branch this workspace syncs was merged or deleted: there is no head
  // to pull to until the user switches off it.
  if (!syncStatus.missingBranch.empty()) {
    std::cerr << color::red() << "error: " << syncStatus.missingMessage
              << color::reset() << std::endl;
    std::cerr << color::dim() << "  (use \"chk switch "
              << syncStatus.missingSwitchTo << "\", then \"chk pull\")"
              << color::reset() << std::endl;
    return 1;
  }

  // Linked repos only sync as part of a pull, so a workspace that is already
  // where it should be still pulls when a linked repo is behind its pin.
  auto linksToSync = [&]() -> std::vector<std::string> {
    return skipLinks ? std::vector<std::string>{}
                     : linkedReposBehindPin(client, ws);
  };

  if (changelist.has_value()) {
    // Targeted sync: only skip the pull when we're already exactly at the
    // requested changelist (upToDate refers to the branch head, not the target)
    if (syncStatus.localChangelistNumber == changelist.value()) {
      auto behind = linksToSync();
      if (behind.empty()) {
        std::cout << "Already at changelist #" << changelist.value() << "."
                  << std::endl;
        return 0;
      }
      std::cout << "Already at changelist #" << changelist.value()
                << ", but linked repos are behind their pins: "
                << joinNames(behind) << ". Syncing them..." << std::endl;
    } else {
      std::cout << "Syncing to changelist #" << changelist.value() << "..."
                << std::endl;
    }
  } else {
    if (syncStatus.upToDate) {
      auto behind = linksToSync();
      if (behind.empty()) {
        std::cout << "Already up to date." << std::endl;
        return 0;
      }
      std::cout << "Up to date, but linked repos are behind their pins: "
                << joinNames(behind) << ". Syncing them..." << std::endl;
    } else {
      std::cout << "Pulling " << syncStatus.changelistsBehind
                << " changelist(s) from remote..." << std::endl;
    }
  }

  // Pull changes (null changelistId = pull to head, null filePaths = all files)
  nlohmann::json pullInput = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"changelistId",
       changelist.has_value() ? nlohmann::json(changelist.value())
                              : nlohmann::json(nullptr)},
      {"filePaths", nullptr},
      {"noProgress", noProgress},
  };
  // Team Sync linked repos: names the user agreed to move despite local
  // changes, being ahead of the pin, or another workspace holding them.
  if (!confirmLinks.empty()) pullInput["confirmLinks"] = confirmLinks;
  if (skipLinks) pullInput["skipLinks"] = true;

  auto pullResult = client.mutate("workspaces.sync.pull", pullInput);

  std::string jobId = pullResult.value("jobId", "");
  if (jobId.empty()) {
    std::cerr << "error: No job ID returned from pull." << std::endl;
    return 1;
  }

  auto jobResult = pollJob(client, jobId, !noProgress);

  if (jobResult.status == "failed") {
    std::cerr << color::red() << "error: " << jobResult.error
              << color::reset() << std::endl;
    // Say how to go ahead when the pull stopped at linked repos.
    if (jobResult.result.is_object() &&
        jobResult.result.contains("linkConfirmations") &&
        jobResult.result["linkConfirmations"].is_array()) {
      std::string repos;
      for (auto& link : jobResult.result["linkConfirmations"]) {
        if (!link.contains("repo") || !link["repo"].is_string()) continue;
        if (!repos.empty()) repos += " ";
        repos += link["repo"].get<std::string>();
      }
      if (!repos.empty()) {
        std::cerr << "To move them and sync, run again with --confirm-links "
                  << repos
                  << ". To sync without them, run again with --skip-links."
                  << std::endl;
      }
    }
    return 1;
  }

  std::cout << color::green() << color::bold()
            << "Pull complete." << color::reset() << std::endl;

  // Report linked repos the pull moved, and pins that moved under it.
  if (jobResult.result.is_object() && jobResult.result.contains("linkedRepos") &&
      jobResult.result["linkedRepos"].is_array()) {
    for (auto& link : jobResult.result["linkedRepos"]) {
      std::string status = link.value("status", "");
      std::string repo = link.value("repo", "");
      if (status == "synced") {
        std::cout << "Linked repo " << repo << " synced to changelist #"
                  << link.value("pin", 0) << "." << std::endl;
        continue;
      }
      // A followed link that didn't land doesn't stop the pull, so say so
      // where a build log will show it, before a build trips over it.
      if (link.value("mode", "") != "follow-pin") continue;
      std::string why;
      if (status == "create-failed") {
        why = "could not create its workspace";
        std::string error = link.value("error", "");
        if (!error.empty()) why += ": " + error;
      } else if (status == "missing-workspace") {
        why = "its workspace is not registered on this machine";
      } else if (status == "not-set-up") {
        why = "no workspace is chosen for it";
      } else if (status == "wrong-repo") {
        why = "the chosen workspace is of another repo";
      } else if (status == "wrong-branch") {
        why = "the chosen workspace is on another branch";
      } else if (status == "overlay-active") {
        why = "the chosen workspace has a feature branch overlaid";
      } else {
        continue;
      }
      std::cerr << color::yellow() << "warning: linked repo " << repo
                << " was not synced to changelist #" << link.value("pin", 0)
                << ": " << why << "." << color::reset() << std::endl;
    }
  }
  if (jobResult.result.is_object() && jobResult.result.contains("stalePins") &&
      jobResult.result["stalePins"].is_array() &&
      !jobResult.result["stalePins"].empty()) {
    std::vector<std::string> stale;
    for (auto& repo : jobResult.result["stalePins"]) {
      if (repo.is_string()) stale.push_back(repo.get<std::string>());
    }
    std::cout << color::yellow() << "A pin moved during the pull for: "
              << joinNames(stale) << ". Run pull again to bring them along."
              << color::reset() << std::endl;
  }

  // Report merge results if any
  if (!jobResult.result.is_null()) {
    if (jobResult.result.contains("cleanMerges") && jobResult.result["cleanMerges"].is_array()) {
      auto& cleanMerges = jobResult.result["cleanMerges"];
      if (!cleanMerges.empty()) {
        std::cout << color::cyan() << cleanMerges.size()
                  << " file(s) auto-merged." << color::reset() << std::endl;
      }
    }
    if (jobResult.result.contains("conflictMerges") && jobResult.result["conflictMerges"].is_array()) {
      auto& conflictMerges = jobResult.result["conflictMerges"];
      if (!conflictMerges.empty()) {
        std::cout << color::red() << color::bold()
                  << conflictMerges.size() << " file(s) have merge conflicts!"
                  << color::reset() << std::endl;
        for (auto& cf : conflictMerges) {
          if (cf.is_string()) {
            std::cout << "  " << color::red() << "! " << cf.get<std::string>()
                      << color::reset() << std::endl;
          }
        }
      }
    }
  }

  std::cout << "Updated to changelist #"
            << (changelist.has_value() ? changelist.value()
                                       : syncStatus.remoteHeadNumber)
            << "." << std::endl;

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: clean (restore pristine workspace state)
// ═════════════════════════════════════════════════════════════════

inline int cmdClean(bool noProgress = false, bool autoYes = false) {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  if (!autoYes) {
    std::cout << color::yellow() << color::bold()
              << "This will restore the workspace to a pristine copy of its "
                 "current changelist:"
              << color::reset() << std::endl;
    std::cout << "  - local modifications to tracked files are reverted"
              << std::endl;
    std::cout << "  - untracked files and directories are DELETED" << std::endl;
    std::cout << "  - checkouts held by this workspace are released"
              << std::endl;
    std::cout << std::endl;
    std::cout << "Type " << color::bold() << "YES" << color::reset()
              << " to continue: ";
    std::cout.flush();
    std::string input;
    std::getline(std::cin, input);
    if (input != "YES") {
      std::cout << "Cancelled." << std::endl;
      return 1;
    }
  }

  std::cout << "Cleaning workspace (reverting local changes and removing "
               "untracked files)..."
            << std::endl;

  nlohmann::json cleanInput = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"noProgress", noProgress},
  };

  auto cleanResult = client.mutate("workspaces.sync.clean", cleanInput);

  std::string jobId = cleanResult.value("jobId", "");
  if (jobId.empty()) {
    std::cerr << "error: No job ID returned from clean." << std::endl;
    return 1;
  }

  auto jobResult = pollJob(client, jobId, !noProgress);

  if (jobResult.status == "failed") {
    std::cerr << color::red() << "error: " << jobResult.error
              << color::reset() << std::endl;
    return 1;
  }

  int restored = 0;
  int deleted = 0;
  if (!jobResult.result.is_null()) {
    restored = jobResult.result.value("restoredFiles", 0);
    deleted = jobResult.result.value("deletedFiles", 0);
  }

  std::cout << color::green() << color::bold() << "Clean complete."
            << color::reset() << std::endl;
  std::cout << color::dim() << "  Restored: " << restored
            << " file(s), removed: " << deleted << " file(s)."
            << color::reset() << std::endl;

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: merge (merge a branch into the current branch)
// ═════════════════════════════════════════════════════════════════

inline int cmdMerge(const std::string& incomingBranch) {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  std::cout << "Merging " << color::cyan() << incomingBranch
            << color::reset() << " into " << color::cyan() << ws.domainBranchName
            << color::reset() << "..." << std::endl;

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"incomingBranchName", incomingBranch},
  };

  auto result = client.mutate("workspaces.branches.merge", input);

  // Display merge result
  if (!result.is_null() && result.contains("mergeChangelist")) {
    auto& mc = result["mergeChangelist"];
    int clNumber = mc.value("number", -1);
    std::string msg = mc.value("message", "");

    // Show just the first line of the merge message
    auto firstNewline = msg.find('\n');
    if (firstNewline != std::string::npos) {
      msg = msg.substr(0, firstNewline);
    }

    std::cout << color::green() << color::bold()
              << "Merge complete." << color::reset() << std::endl;
    std::cout << "Created changelist #" << clNumber;
    if (!msg.empty()) {
      std::cout << ": " << msg;
    }
    std::cout << std::endl;

    if (result.contains("deletedBranch") && result["deletedBranch"].is_string()) {
      std::cout << color::dim() << "Branch '"
                << result["deletedBranch"].get<std::string>()
                << "' has been deleted." << color::reset() << std::endl;
    }
  } else {
    std::cout << color::green() << color::bold()
              << "Merge complete." << color::reset() << std::endl;
  }

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: log (show history)
// ═════════════════════════════════════════════════════════════════

// ─── Pager helper ────────────────────────────────────────────────

inline FILE* openPager(const std::string& output) {
#ifdef _WIN32
  // On Windows, check if stdout is a console handle
  HANDLE hOut = GetStdHandle(STD_OUTPUT_HANDLE);
  if (hOut == INVALID_HANDLE_VALUE) return nullptr;
  DWORD mode;
  if (!GetConsoleMode(hOut, &mode)) return nullptr;
  // Check if output fits in the terminal, skip pager if so
  CONSOLE_SCREEN_BUFFER_INFO csbi;
  if (GetConsoleScreenBufferInfo(hOut, &csbi)) {
    int termHeight = csbi.srWindow.Bottom - csbi.srWindow.Top + 1;
    int lineCount = 1;
    for (char c : output) {
      if (c == '\n') lineCount++;
    }
    if (lineCount <= termHeight) return nullptr;
  }
  FILE* pager = _popen("less -FRX 2>nul || more", "w");
  return pager;
#else
  if (!isatty(fileno(stdout))) return nullptr;
  // Check if output fits in the terminal, skip pager if so
  struct winsize w;
  if (ioctl(fileno(stdout), TIOCGWINSZ, &w) == 0 && w.ws_row > 0) {
    int lineCount = 1;
    for (char c : output) {
      if (c == '\n') lineCount++;
    }
    if (lineCount <= static_cast<int>(w.ws_row)) return nullptr;
  }
  const char* pagerEnv = getenv("PAGER");
  std::string pagerCmd = pagerEnv ? pagerEnv : "less -FRX";
  FILE* pager = popen(pagerCmd.c_str(), "w");
  return pager;
#endif
}

inline void closePager(FILE* pager) {
  if (!pager) return;
#ifdef _WIN32
  _pclose(pager);
#else
  pclose(pager);
#endif
}

inline int cmdLog(int limit = 0) {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  int count = (limit > 0) ? limit : 100;

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"count", count},
  };

  auto result = client.query("workspaces.history.get", input);

  if (result.is_null() || !result.is_array() || result.empty()) {
    std::cout << "No history found." << std::endl;
    return 0;
  }

  // If a limit was explicitly set, truncate the result
  if (limit > 0 && static_cast<int>(result.size()) > limit) {
    result = nlohmann::json(
        std::vector<nlohmann::json>(result.begin(), result.begin() + limit));
  }

  // Build output string
  std::ostringstream out;
  for (auto& entry : result) {
    Changelist cl;
    from_json(entry, cl);

    out << color::yellow() << "changelist " << cl.number
        << color::reset() << "\n";

    std::string author;
    if (!cl.user.name.empty()) {
      author = cl.user.name;
    } else if (!cl.user.username.empty()) {
      author = cl.user.username;
    } else {
      author = cl.user.email;
    }

    if (!author.empty()) {
      out << "Author: " << author << "\n";
    }
    if (!cl.createdAt.empty()) {
      out << "Date:   " << cl.createdAt << "\n";
    }
    out << "\n";
    if (!cl.message.empty()) {
      out << "    " << cl.message << "\n";
    } else {
      out << "    " << color::dim() << "(no message)" << color::reset() << "\n";
    }
    out << "\n";
  }

  std::string output = out.str();

  // Page output if interactive TTY and output exceeds terminal height
  FILE* pager = openPager(output);
  if (pager) {
    fwrite(output.c_str(), 1, output.size(), pager);
    closePager(pager);
  } else {
    std::cout << output;
  }

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: branch (list branches)
// ═════════════════════════════════════════════════════════════════

inline int cmdBranch() {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"includeArchived", false},
  };

  auto result = client.query("workspaces.branches.list", input);

  if (result.is_null()) {
    std::cout << "No branches found." << std::endl;
    return 0;
  }

  std::string currentBranch;
  if (result.contains("currentBranchName")) {
    currentBranch = result["currentBranchName"].get<std::string>();
  }

  std::vector<Branch> branches;
  if (result.contains("branches") && result["branches"].is_array()) {
    for (auto& entry : result["branches"]) {
      Branch b;
      from_json(entry, b);
      branches.push_back(b);
    }
  }

  if (branches.empty()) {
    std::cout << "No branches found." << std::endl;
    return 0;
  }

  for (auto& branch : branches) {
    bool isCurrent = (branch.name == currentBranch);
    if (isCurrent) {
      std::cout << color::green() << "* " << branch.name << color::reset();
    } else {
      std::cout << "  " << branch.name;
    }

    // Show branch type and head
    std::cout << color::dim();
    if (!branch.type.empty()) {
      std::cout << " [" << branch.type << "]";
    }
    if (branch.headNumber > 0) {
      std::cout << " (head: #" << branch.headNumber << ")";
    }
    if (!branch.parentBranchName.empty()) {
      std::cout << " <- " << branch.parentBranchName;
    }
    std::cout << color::reset() << std::endl;
  }

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: switch (switch to a different branch)
// ═════════════════════════════════════════════════════════════════

inline int cmdSwitch(const std::string& branchName) {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  // Switching to the domain root with a feature branch overlaid is how you
  // leave the overlay (including one that was merged or deleted), so it is
  // only a no-op with nothing overlaid.
  if (branchName == ws.domainBranchName && ws.activeBranches.empty()) {
    std::cout << "Already on branch '" << branchName << "'." << std::endl;
    return 0;
  }

  std::cout << "Switching to branch '" << branchName << "'..." << std::endl;

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"branchName", branchName},
  };

  try {
    auto result = client.mutate("workspaces.branches.switch", input);

    std::string newBranch = result.value("branchName", branchName);
    std::cout << color::green() << color::bold()
              << "Switched to branch '" << newBranch << "'."
              << color::reset() << std::endl;
    return 0;
  } catch (std::exception& e) {
    std::string msg = e.what();
    // Surface the error message from the daemon
    try {
      auto errJson = nlohmann::json::parse(msg);
      if (errJson.contains("message")) {
        msg = errJson["message"].get<std::string>();
      }
    } catch (...) {
    }
    std::cerr << color::red() << "error: " << msg
              << color::reset() << std::endl;
    return 1;
  }
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: rename (rename the current workspace)
// ═════════════════════════════════════════════════════════════════

inline int cmdRename(const std::string& rawName) {
  // Trim surrounding whitespace; the server rejects a blank name anyway, but
  // this gives a clearer message.
  const auto first = rawName.find_first_not_of(" \t\r\n");
  const auto last = rawName.find_last_not_of(" \t\r\n");
  std::string name = first == std::string::npos
                         ? std::string()
                         : rawName.substr(first, last - first + 1);
  if (name.empty()) {
    std::cerr << color::red() << "error: workspace name cannot be empty"
              << color::reset() << std::endl;
    return 1;
  }
  if (name.size() > 100) {
    std::cerr << color::red()
              << "error: workspace name must be at most 100 characters"
              << color::reset() << std::endl;
    return 1;
  }

  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  if (name == ws.workspaceName) {
    std::cout << "Workspace is already named '" << name << "'." << std::endl;
    return 0;
  }

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"name", name},
  };

  try {
    client.mutate("workspaces.ops.rename", input);
    std::cout << color::green() << "Workspace renamed: " << color::reset()
              << ws.workspaceName << " -> " << name << std::endl;
    return 0;
  } catch (std::exception& e) {
    std::string msg = e.what();
    try {
      auto errJson = nlohmann::json::parse(msg);
      if (errJson.contains("message")) {
        msg = errJson["message"].get<std::string>();
      }
    } catch (...) {
    }
    std::cerr << color::red() << "error: " << msg
              << color::reset() << std::endl;
    return 1;
  }
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: checkout (check out a controlled file)
// ═════════════════════════════════════════════════════════════════

inline int cmdCheckout(const std::string& file, bool exclusive) {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  std::string resolved = resolveWorkspacePath(ctx.root, file);

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"path", resolved},
      {"forceExclusive", exclusive},
  };

  client.mutate("workspaces.pending.checkout", input);

  std::cout << color::green() << "Checked out: " << resolved << color::reset();
  if (exclusive) {
    std::cout << " (exclusive)";
  }
  std::cout << std::endl;

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: revert (revert files to head)
// ═════════════════════════════════════════════════════════════════

inline int cmdRevert(const std::vector<std::string>& files) {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  std::vector<std::string> resolvedPaths;
  for (auto& file : files) {
    std::string resolved = resolveWorkspacePath(ctx.root, file);
    resolvedPaths.push_back(resolved);
  }

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"filePaths", resolvedPaths},
  };

  client.mutate("workspaces.pending.revertFiles", input);

  for (auto& path : resolvedPaths) {
    std::cout << color::yellow() << "  ~ " << path << color::reset() << std::endl;
  }
  std::cout << resolvedPaths.size() << " file(s) reverted." << std::endl;

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: revert --unchanged (revert files identical to head)
// ═════════════════════════════════════════════════════════════════

/**
 * Reverts the pending changes whose content is identical to their head
 * version, as `p4 revert -a` does. With no files, considers every pending
 * change. Files that differ are left alone.
 */
inline int cmdRevertUnchanged(const std::vector<std::string>& files) {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
  };
  if (!files.empty()) {
    std::vector<std::string> resolvedPaths;
    for (auto& file : files) {
      resolvedPaths.push_back(resolveWorkspacePath(ctx.root, file));
    }
    input["filePaths"] = resolvedPaths;
  }

  auto result = client.mutate("workspaces.pending.revertUnchanged", input);

  size_t reverted = 0;
  if (result.contains("reverted") && result["reverted"].is_array()) {
    for (auto& path : result["reverted"]) {
      std::cout << color::yellow() << "  ~ " << path.get<std::string>()
                << color::reset() << std::endl;
      ++reverted;
    }
  }

  // Only explain why a file was kept when it was asked for by name; with no
  // files, every changed file would be listed.
  if (!files.empty() && result.contains("kept") && result["kept"].is_array()) {
    for (auto& kept : result["kept"]) {
      std::cout << color::dim() << "  = " << kept.value("filePath", "")
                << " (" << kept.value("reason", "") << ")" << color::reset()
                << std::endl;
    }
  }

  std::cout << reverted << " unchanged file(s) reverted." << std::endl;
  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: diff (show diff for a file)
// ═════════════════════════════════════════════════════════════════

inline int cmdDiff(const std::string& file) {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  std::string resolved = resolveWorkspacePath(ctx.root, file);

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"path", resolved},
  };

  auto result = client.query("workspaces.pending.diffFile", input);

  if (result.is_null()) {
    std::cout << "No diff available for: " << resolved << std::endl;
    return 0;
  }

  std::string left = result.value("left", "");
  std::string right = result.value("right", "");

  if (left.empty() && right.empty()) {
    std::cout << "No changes detected for: " << resolved << std::endl;
    return 0;
  }

  // Simple unified-style diff output
  std::cout << color::bold() << "--- a/" << resolved << color::reset() << std::endl;
  std::cout << color::bold() << "+++ b/" << resolved << color::reset() << std::endl;

  // Split into lines and show differences
  auto splitLines = [](const std::string& text) -> std::vector<std::string> {
    std::vector<std::string> lines;
    std::istringstream stream(text);
    std::string line;
    while (std::getline(stream, line)) {
      lines.push_back(line);
    }
    return lines;
  };

  auto leftLines = splitLines(left);
  auto rightLines = splitLines(right);

  // Simple line-by-line comparison
  size_t maxLines = std::max(leftLines.size(), rightLines.size());
  for (size_t i = 0; i < maxLines; i++) {
    std::string l = (i < leftLines.size()) ? leftLines[i] : "";
    std::string r = (i < rightLines.size()) ? rightLines[i] : "";

    if (l != r) {
      if (!l.empty()) {
        std::cout << color::red() << "-" << l << color::reset() << std::endl;
      }
      if (!r.empty()) {
        std::cout << color::green() << "+" << r << color::reset() << std::endl;
      }
    } else {
      std::cout << " " << l << std::endl;
    }
  }

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: init (initialize a workspace)
// ═════════════════════════════════════════════════════════════════

inline int cmdInit(const std::string& repoArg,
                   const std::string& branchName = "main",
                   const std::string& accountArg = "") {
  fs::path cwd = fs::current_path();

  // Check if workspace already exists
  if (fs::exists(cwd / ".checkpoint")) {
    std::cerr << color::red() << "error: workspace already initialized in this directory."
              << color::reset() << std::endl;
    return 1;
  }

  // Connect to daemon (resident, or an ephemeral one for headless use)
  std::string baseUrl = resolveGlobalDaemonBaseUrl();
  DaemonClient client(baseUrl);

  // Get authenticated user / daemon id
  auto usersResult = client.query("auth.getUsers");
  if (usersResult.is_null() ||
      !usersResult.contains("users") ||
      !usersResult["users"].is_array() ||
      usersResult["users"].empty()) {
    std::cerr << color::red()
              << "error: not authenticated. Please sign in via the Checkpoint desktop app."
              << color::reset() << std::endl;
    return 1;
  }

  std::vector<User> users;
  for (auto& entry : usersResult["users"]) {
    User u;
    from_json(entry, u);
    users.push_back(u);
  }

  User user;
  if (!accountArg.empty()) {
    // Non-interactive account selection by email or username (for CI)
    bool found = false;
    for (auto& u : users) {
      if (u.email == accountArg || u.username == accountArg) {
        user = u;
        found = true;
        break;
      }
    }
    if (!found) {
      std::cerr << color::red() << "error: no logged-in account matches '"
                << accountArg << "'." << color::reset() << std::endl;
      return 1;
    }
  } else if (users.size() == 1) {
    user = users[0];
  } else {
    // Multiple accounts, prompt user to select
    std::vector<std::string> userLabels;
    for (auto& u : users) {
      std::string label = u.name.empty() ? u.username : u.name;
      if (label.empty()) label = u.email;
      if (!u.email.empty() && label != u.email) {
        label += " <" + u.email + ">";
      }
      userLabels.push_back(label);
    }

    auto choice = interactiveSelect("Select an account:", userLabels);
    if (!choice.has_value()) {
      std::cout << "Cancelled." << std::endl;
      return 1;
    }
    user = users[choice.value()];
  }

  std::string daemonId = user.daemonId;

  if (daemonId.empty()) {
    std::cerr << color::red() << "error: could not determine daemon ID from auth."
              << color::reset() << std::endl;
    return 1;
  }

  // Fetch orgs
  nlohmann::json orgsInput = {{"daemonId", daemonId}};
  auto orgsResult = client.query("orgs.list", orgsInput);

  if (orgsResult.is_null() ||
      !orgsResult.contains("orgs") ||
      !orgsResult["orgs"].is_array() ||
      orgsResult["orgs"].empty()) {
    std::cerr << color::red()
              << "error: no organizations found. Create one in the Checkpoint web app first."
              << color::reset() << std::endl;
    return 1;
  }

  std::vector<Org> orgs;
  for (auto& entry : orgsResult["orgs"]) {
    Org o;
    from_json(entry, o);
    orgs.push_back(o);
  }

  std::string selectedOrgId;
  std::string selectedOrgName;
  std::string selectedRepoId;
  std::string selectedRepoName;

  if (!repoArg.empty()) {
    // Parse orgName/repoName
    auto slashPos = repoArg.find('/');
    if (slashPos == std::string::npos) {
      std::cerr << color::red()
                << "error: invalid format. Expected orgName/repoName."
                << color::reset() << std::endl;
      return 1;
    }

    std::string orgName = repoArg.substr(0, slashPos);
    std::string repoName = repoArg.substr(slashPos + 1);

    // Find org by name
    for (auto& org : orgs) {
      if (org.name == orgName) {
        selectedOrgId = org.id;
        selectedOrgName = org.name;
        // Find repo by name within the org
        for (auto& repo : org.repos) {
          if (repo.name == repoName) {
            selectedRepoId = repo.id;
            selectedRepoName = repo.name;
            break;
          }
        }
        break;
      }
    }

    if (selectedOrgId.empty()) {
      std::cerr << color::red() << "error: organization '" << orgName
                << "' not found." << color::reset() << std::endl;
      return 1;
    }
    if (selectedRepoId.empty()) {
      std::cerr << color::red() << "error: repository '" << repoName
                << "' not found in organization '" << orgName << "'."
                << color::reset() << std::endl;
      return 1;
    }
  } else {
    // Interactive org selection
    std::vector<std::string> orgNames;
    for (auto& org : orgs) {
      orgNames.push_back(org.name);
    }

    auto orgChoice = interactiveSelect("Select an organization:", orgNames);
    if (!orgChoice.has_value()) {
      std::cout << "Cancelled." << std::endl;
      return 1;
    }

    auto& chosenOrg = orgs[orgChoice.value()];
    selectedOrgId = chosenOrg.id;
    selectedOrgName = chosenOrg.name;

    if (chosenOrg.repos.empty()) {
      std::cerr << color::red()
                << "error: no repositories in organization '" << chosenOrg.name
                << "'. Create one in the web app first."
                << color::reset() << std::endl;
      return 1;
    }

    // Interactive repo selection
    std::vector<std::string> repoNames;
    for (auto& repo : chosenOrg.repos) {
      repoNames.push_back(repo.name);
    }

    auto repoChoice = interactiveSelect("Select a repository:", repoNames);
    if (!repoChoice.has_value()) {
      std::cout << "Cancelled." << std::endl;
      return 1;
    }

    auto& chosenRepo = chosenOrg.repos[repoChoice.value()];
    selectedRepoId = chosenRepo.id;
    selectedRepoName = chosenRepo.name;
  }

  // Use the current directory name as the workspace name
  std::string workspaceName = cwd.filename().string();
  std::string localPath = cwd.string();

  // Replace backslashes with forward slashes for consistency
  std::replace(localPath.begin(), localPath.end(), '\\', '/');

  std::cout << "Initializing workspace for "
            << color::bold() << selectedOrgName << "/" << selectedRepoName
            << color::reset() << "..." << std::endl;

  // Create workspace via daemon
  nlohmann::json createInput = {
      {"daemonId", daemonId},
      {"name", workspaceName},
      {"repoId", selectedRepoId},
      {"path", localPath},
      {"defaultBranchName", branchName.empty() ? "main" : branchName},
  };

  auto result = client.mutate("workspaces.ops.create", createInput);

  std::cout << color::green() << color::bold()
            << "Workspace initialized successfully!" << color::reset() << std::endl;
  std::cout << color::dim() << "  Organization: " << selectedOrgName << color::reset() << std::endl;
  std::cout << color::dim() << "  Repository:   " << selectedRepoName << color::reset() << std::endl;
  std::cout << color::dim() << "  Workspace:    " << workspaceName << color::reset() << std::endl;
  std::cout << color::dim() << "  Path:         " << localPath << color::reset() << std::endl;

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: accounts (list authenticated accounts)
// ═════════════════════════════════════════════════════════════════

inline int cmdAccounts() {
  std::string baseUrl = resolveGlobalDaemonBaseUrl();
  DaemonClient client(baseUrl);

  auto usersResult = client.query("auth.getUsers");
  if (usersResult.is_null() ||
      !usersResult.contains("users") ||
      !usersResult["users"].is_array() ||
      usersResult["users"].empty()) {
    std::cout << "No authenticated accounts." << std::endl;
    std::cout << color::dim() << "  (use \"chk login\" to sign in)"
              << color::reset() << std::endl;
    return 0;
  }

  auto& users = usersResult["users"];
  std::cout << color::bold() << "Authenticated accounts:"
            << color::reset() << std::endl;
  std::cout << std::endl;

  for (auto& entry : users) {
    User user;
    from_json(entry, user);

    std::string displayName = user.name.empty() ? user.username : user.name;
    if (displayName.empty()) {
      displayName = user.email;
    }

    std::cout << "  " << color::green() << displayName << color::reset();
    if (!user.email.empty() && displayName != user.email) {
      std::cout << color::dim() << " <" << user.email << ">" << color::reset();
    }
    std::cout << std::endl;

    std::cout << "    " << color::dim() << "ID:       " << user.id << color::reset() << std::endl;
    std::cout << "    " << color::dim() << "Daemon:   " << user.daemonId << color::reset() << std::endl;
    std::cout << "    " << color::dim() << "Endpoint: " << user.endpoint << color::reset() << std::endl;
    std::cout << std::endl;
  }

  std::cout << users.size() << " account(s) total." << std::endl;

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: login (authenticate with a Checkpoint server)
// ═════════════════════════════════════════════════════════════════

inline int cmdLogin(const std::string& endpoint, const std::string& daemonId,
                    const std::string& token = "") {
  std::string baseUrl = resolveGlobalDaemonBaseUrl();
  DaemonClient client(baseUrl);

  // Non-interactive, headless/CI login: validate and persist a pre-minted API
  // token instead of running the browser device-code flow.
  if (!token.empty()) {
    nlohmann::json input = {
        {"endpoint", endpoint},
        {"daemonId", daemonId},
        {"token", token},
    };
    nlohmann::json result;
    try {
      result = client.mutate("auth.loginWithToken", input);
    } catch (const std::exception& e) {
      std::cerr << color::red() << "error: login failed: " << e.what()
                << color::reset() << std::endl;
      return 1;
    }

    std::string displayName;
    if (result.contains("user")) {
      auto& u = result["user"];
      std::string name = jsonStr(u, "name");
      std::string email = jsonStr(u, "email");
      std::string username = jsonStr(u, "username");
      displayName = !name.empty() ? name : (!username.empty() ? username : email);
    }

    std::cout << color::green() << color::bold()
              << "Authenticated successfully!" << color::reset() << std::endl;
    if (!displayName.empty()) {
      std::cout << color::dim() << "  Signed in as: " << displayName
                << color::reset() << std::endl;
    }
    std::cout << color::dim() << "  Daemon ID:    " << daemonId
              << color::reset() << std::endl;
    return 0;
  }

  std::cout << "Authenticating with " << color::bold() << endpoint
            << color::reset() << "..." << std::endl;

  // Call auth.login on the daemon, this returns { code, url } immediately
  // and the daemon opens the browser + polls for authorization in the background
  nlohmann::json loginInput = {
      {"endpoint", endpoint},
      {"daemonId", daemonId},
  };

  nlohmann::json loginResult;
  try {
    loginResult = client.mutate("auth.login", loginInput);
  } catch (const std::exception& e) {
    std::cerr << color::red() << "error: failed to start login: " << e.what()
              << color::reset() << std::endl;
    return 1;
  }

  std::string code = loginResult.value("code", "");
  std::string url = loginResult.value("url", "");

  if (code.empty() || url.empty()) {
    std::cerr << color::red() << "error: daemon returned invalid login response."
              << color::reset() << std::endl;
    return 1;
  }

  std::cout << std::endl;
  std::cout << "A browser window should have opened. If not, open this URL:" << std::endl;
  std::cout << std::endl;
  std::cout << "  " << color::cyan() << color::bold() << url << color::reset() << std::endl;
  std::cout << std::endl;
  std::cout << "Your device code is: " << color::yellow() << color::bold()
            << code << color::reset() << std::endl;
  std::cout << std::endl;
  std::cout << "Waiting for authorization..." << std::flush;

  // Poll auth.getUser until the daemon has the token
  nlohmann::json getUserInput = {{"daemonId", daemonId}};
  constexpr int maxAttempts = 5 * 60;  // 5 minutes at 1 second intervals

  for (int i = 0; i < maxAttempts; i++) {
    std::this_thread::sleep_for(std::chrono::seconds(1));

    try {
      auto userResult = client.query("auth.getUser", getUserInput);
      if (!userResult.is_null() && userResult.contains("user")) {
        auto& u = userResult["user"];
        std::string name = jsonStr(u, "name");
        std::string email = jsonStr(u, "email");
        std::string username = jsonStr(u, "username");

        std::string displayName = name.empty() ? username : name;
        if (displayName.empty()) {
          displayName = email;
        }

        std::cout << std::endl
                  << std::endl;
        std::cout << color::green() << color::bold()
                  << "Authenticated successfully!" << color::reset() << std::endl;
        std::cout << color::dim() << "  Signed in as: " << displayName;
        if (!email.empty() && displayName != email) {
          std::cout << " <" << email << ">";
        }
        std::cout << color::reset() << std::endl;
        std::cout << color::dim() << "  Daemon ID:    " << daemonId
                  << color::reset() << std::endl;

        return 0;
      }
    } catch (...) {
      // Not yet authorized, keep polling
    }

    // Print a dot every 5 seconds to show progress
    if (i % 5 == 4) {
      std::cout << "." << std::flush;
    }
  }

  std::cout << std::endl;
  std::cerr << color::red()
            << "error: timed out waiting for authorization (5 minutes)."
            << color::reset() << std::endl;
  return 1;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: logout (remove authentication for a Checkpoint server)
// ═════════════════════════════════════════════════════════════════

inline int cmdLogout() {
  std::string baseUrl = resolveGlobalDaemonBaseUrl();
  DaemonClient client(baseUrl);

  auto usersResult = client.query("auth.getUsers");
  if (usersResult.is_null() ||
      !usersResult.contains("users") ||
      !usersResult["users"].is_array() ||
      usersResult["users"].empty()) {
    std::cout << "No authenticated accounts." << std::endl;
    std::cout << color::dim() << "  (use \"chk login\" to sign in)"
              << color::reset() << std::endl;
    return 0;
  }

  // Interactive account selection
  auto& users = usersResult["users"];
  std::vector<std::string> endpoints;
  for (auto& user : users) {
    endpoints.push_back(user["endpoint"].get<std::string>());
  }

  auto endpointChoice = interactiveSelect("Select an account to log out:", endpoints);
  if (!endpointChoice.has_value()) {
    std::cout << "Cancelled." << std::endl;
    return 1;
  }

  auto& chosenEndpoint = endpoints[endpointChoice.value()];

  for (auto& user : users) {
    if (user["endpoint"].get<std::string>() == chosenEndpoint) {
      std::string daemonId = user.value("daemonId", "");
      if (!daemonId.empty()) {
        nlohmann::json logoutInput = {{"daemonId", daemonId}};
        client.mutate("auth.logout", logoutInput);
        std::cout << color::green() << "Logged out of " << chosenEndpoint
                  << color::reset() << std::endl;
        return 0;
      }
    }
  }

  std::cerr << color::red() << "error: failed to find daemon ID for selected account."
            << color::reset() << std::endl;

  return 1;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: artifact upload
// ═════════════════════════════════════════════════════════════════

/**
 * chk artifact upload: attaches build outputs to an existing changelist as
 * the `type` artifact set. With no files named, the daemon collects the files
 * teamsync.yaml's include and exclude patterns for the type select, and the
 * upload replaces the set. Named files and folders are added to the set
 * unless `replace` is set. .chkignore never applies.
 */
inline int cmdArtifactUpload(int changelistNumber,
                             const std::vector<std::string>& files,
                             const std::string& message,
                             const std::string& type,
                             bool replace = false) {
  auto ctx = getWorkspaceContext();
  auto& client = ctx.client;
  auto& ws = ctx.workspace;

  nlohmann::json modifications = nlohmann::json::array();
  for (const auto& filePath : files) {
    // Normalize path relative to workspace root
    auto absPath = fs::absolute(filePath);
    auto relPath = fs::relative(absPath, ctx.root);
    std::string relStr = relPath.generic_string();

    if (!fs::exists(absPath)) {
      std::cerr << color::red() << "error: File not found: " << filePath
                << color::reset() << std::endl;
      return 1;
    }

    modifications.push_back({
        {"path", relStr},
        {"delete", false},
    });
  }

  std::string submitMessage = message.empty()
                                  ? ("Artifact upload for CL #" + std::to_string(changelistNumber))
                                  : message;

  nlohmann::json input = {
      {"daemonId", ws.daemonId},
      {"workspaceId", ws.id},
      {"changelistNumber", changelistNumber},
      {"modifications", modifications},
      {"type", type},
      {"message", submitMessage},
  };
  // Left out, the daemon replaces only when it collects the files itself.
  if (replace) input["replace"] = true;

  auto result = client.mutate("workspaces.artifacts.upload", input);

  std::string jobId = result.value("jobId", "");
  if (jobId.empty()) {
    std::cerr << "error: No job ID returned from artifact upload." << std::endl;
    return 1;
  }

  std::cout << "Uploading " << type << " artifacts for CL #" << changelistNumber
            << (files.empty() ? " (files from teamsync.yaml)" : "") << "..."
            << std::endl;

  auto jobResult = pollJob(client, jobId);

  if (jobResult.status == "failed") {
    std::cerr << color::red() << "error: " << jobResult.error
              << color::reset() << std::endl;
    return 1;
  }

  int count = jobResult.result.is_object()
                  ? jobResult.result.value("fileCount", 0)
                  : 0;
  bool replaced = jobResult.result.is_object() &&
                  jobResult.result.value("replaced", false);
  std::cout << color::green() << color::bold() << "Uploaded " << count
            << " file(s) as the " << type << " artifacts of CL #"
            << changelistNumber
            << (replaced ? ", replacing the earlier set." : ".")
            << color::reset() << std::endl;

  return 0;
}

/**
 * chk unlink, Interactively select a workspace to unlink from the daemon.
 * Stops watching and removes from daemon.json, but does NOT delete .checkpoint.
 */
inline int cmdUnlink() {
  // Connect to daemon (resident, or an ephemeral one for headless use)
  std::string baseUrl = resolveGlobalDaemonBaseUrl();
  DaemonClient client(baseUrl);

  // Get authenticated users
  auto usersResult = client.query("auth.getUsers");
  if (usersResult.is_null() ||
      !usersResult.contains("users") ||
      !usersResult["users"].is_array() ||
      usersResult["users"].empty()) {
    std::cerr << color::red()
              << "error: not authenticated. Please sign in via the Checkpoint desktop app."
              << color::reset() << std::endl;
    return 1;
  }

  std::vector<User> users;
  for (auto& entry : usersResult["users"]) {
    User u;
    from_json(entry, u);
    users.push_back(u);
  }

  User user;
  if (users.size() == 1) {
    user = users[0];
  } else {
    std::vector<std::string> userLabels;
    for (auto& u : users) {
      std::string label = u.name.empty() ? u.username : u.name;
      if (label.empty()) label = u.email;
      if (!u.email.empty() && label != u.email) {
        label += " <" + u.email + ">";
      }
      userLabels.push_back(label);
    }

    auto choice = interactiveSelect("Select an account:", userLabels);
    if (!choice.has_value()) {
      std::cout << "Cancelled." << std::endl;
      return 1;
    }
    user = users[choice.value()];
  }

  std::string daemonId = user.daemonId;

  // Fetch local workspaces for this daemon
  nlohmann::json listInput = {{"daemonId", daemonId}};
  auto wsResult = client.query("workspaces.ops.list.local", listInput);

  if (wsResult.is_null() ||
      !wsResult.contains("workspaces") ||
      !wsResult["workspaces"].is_array() ||
      wsResult["workspaces"].empty()) {
    std::cout << "No linked workspaces found." << std::endl;
    return 0;
  }

  struct WorkspaceEntry {
    std::string id;
    std::string name;
    std::string localPath;
    std::string domainBranchName;
  };

  std::vector<WorkspaceEntry> workspaces;
  for (auto& entry : wsResult["workspaces"]) {
    WorkspaceEntry ws;
    ws.id = entry.value("id", "");
    ws.name = entry.value("name", "");
    ws.localPath = entry.value("localPath", "");
    ws.domainBranchName = entry.value(
        "domainBranchName", entry.value("branchName", ""));
    workspaces.push_back(ws);
  }

  // Build display labels
  std::vector<std::string> labels;
  for (auto& ws : workspaces) {
    std::string label = ws.localPath;
    if (!ws.domainBranchName.empty()) {
      label += " (" + ws.domainBranchName + ")";
    }
    labels.push_back(label);
  }

  auto choice = interactiveSelect("Select a workspace to unlink:", labels);
  if (!choice.has_value()) {
    std::cout << "Cancelled." << std::endl;
    return 0;
  }

  auto& selected = workspaces[choice.value()];

  // Call daemon to unlink
  nlohmann::json removeInput = {
      {"daemonId", daemonId},
      {"workspaceId", selected.id},
  };
  client.mutate("workspaces.ops.remove", removeInput);

  std::cout << color::green() << "Workspace unlinked: " << color::reset()
            << selected.localPath << std::endl;
  std::cout << color::dim()
            << "The .checkpoint directory was preserved. Run 'chk init' to re-link."
            << color::reset() << std::endl;

  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: worktree (workspaces cloned from this one)
// ═════════════════════════════════════════════════════════════════

/** The absolute, normalized form of a folder the user typed. */
inline fs::path worktreeFolder(const std::string& input) {
  fs::path folder = fs::absolute(fs::path(input)).lexically_normal();
  // A trailing separator leaves an empty last component.
  return folder.has_filename() ? folder : folder.parent_path();
}

inline std::string formatGigabytes(double bytes) {
  char text[32];
  if (bytes < 1024.0 * 1024.0 * 1024.0) {
    std::snprintf(text, sizeof(text), "%.1f MB", bytes / (1024.0 * 1024.0));
  } else {
    std::snprintf(text, sizeof(text), "%.1f GB",
                  bytes / (1024.0 * 1024.0 * 1024.0));
  }
  return text;
}

inline int cmdWorktreeAdd(const std::string& path, const std::string& branch,
                          const std::string& newBranch,
                          const std::string& name,
                          const std::vector<std::string>& include,
                          const std::vector<std::string>& exclude,
                          bool noProgress) {
  auto ctx = getWorkspaceContext();
  fs::path folder = worktreeFolder(path);

  nlohmann::json input = {
      {"daemonId", ctx.workspace.daemonId},
      {"workspaceId", ctx.workspace.id},
      {"path", folder.generic_string()},
      {"include", include},
      {"exclude", exclude},
  };
  if (!branch.empty()) input["branch"] = branch;
  if (!newBranch.empty()) input["newBranch"] = newBranch;
  if (!name.empty()) input["name"] = name;

  auto started = ctx.client.mutate("workspaces.worktrees.create", input);
  auto job = pollJob(ctx.client, started["jobId"].get<std::string>(),
                     !noProgress);
  if (job.status != "completed") {
    std::cerr << color::red() << "error: " << job.error << color::reset()
              << std::endl;
    return 1;
  }

  const auto& r = job.result;
  bool shares = r.value("sharesStorage", false);
  std::cout << color::green() << "Worktree created: " << color::reset()
            << folder.string() << std::endl;
  std::cout << "  On " << r.value("branchName", "") << " at CL #"
            << r.value("changelistNumber", 0) << ". "
            << r.value("clonedFiles", 0) << " file(s) "
            << (shares ? "cloned" : "copied") << " ("
            << formatGigabytes(r.value("clonedBytes", 0.0))
            << (shares ? ", sharing disk space until changed), " : "), ")
            << r.value("pulledFiles", 0) << " pulled." << std::endl;
  return 0;
}

inline int cmdWorktreeInclude(const std::vector<std::string>& rules,
                              bool noProgress) {
  auto ctx = getWorkspaceContext();
  nlohmann::json input = {
      {"daemonId", ctx.workspace.daemonId},
      {"workspaceId", ctx.workspace.id},
      {"include", rules},
  };
  auto started = ctx.client.mutate("workspaces.worktrees.include", input);
  auto job = pollJob(ctx.client, started["jobId"].get<std::string>(),
                     !noProgress);
  if (job.status != "completed") {
    std::cerr << color::red() << "error: " << job.error << color::reset()
              << std::endl;
    return 1;
  }

  const auto& r = job.result;
  int cloned = r.value("clonedFiles", 0);
  int pulled = r.value("pulledFiles", 0);
  if (cloned + pulled == 0) {
    std::cout << "This worktree already has every file those rules match."
              << std::endl;
  } else {
    bool shares = r.value("sharesStorage", false);
    std::cout << color::green() << "Added " << cloned + pulled
              << " file(s): " << color::reset() << cloned
              << (shares ? " cloned (" : " copied (")
              << formatGigabytes(r.value("clonedBytes", 0.0))
              << (shares ? ", sharing disk space until changed), " : "), ")
              << pulled << " pulled." << std::endl;
  }
  int leftOut = r.value("stillLeftOut", 0);
  if (leftOut > 0) {
    std::cout << "  " << leftOut << " matching file(s) are still left out by "
              << "this worktree's other rules." << std::endl;
  }
  if (r.contains("setAside")) {
    for (const auto& f : r["setAside"]) {
      std::cout << color::yellow() << "  Your local " << f.value("relativePath", "")
                << " was in the way; it is kept at "
                << f.value("backupPath", "") << color::reset() << std::endl;
    }
  }
  return 0;
}

inline int cmdWorktreeList() {
  auto ctx = getWorkspaceContext();
  nlohmann::json input = {{"daemonId", ctx.workspace.daemonId}};
  auto result = ctx.client.query("workspaces.worktrees.list", input);
  if (result["worktrees"].empty()) {
    std::cout << "No worktrees." << std::endl;
    return 0;
  }
  for (const auto& w : result["worktrees"]) {
    std::cout << w.value("localPath", "") << "  " << color::cyan()
              << w.value("branchName", "") << color::reset() << color::dim()
              << "  (from " << w.value("sourcePath", "") << ")"
              << color::reset() << std::endl;
  }
  return 0;
}

inline int cmdWorktreeRemove(const std::string& path, bool force) {
  fs::path folder = worktreeFolder(path);
  if (!fs::exists(folder / ".checkpoint" / "workspace.json")) {
    std::cerr << color::red() << "error: there is no worktree at "
              << folder.string() << color::reset() << std::endl;
    return 1;
  }
  WorkspaceConfig ws = readWorkspaceConfig(folder);

  // The current directory, and an ephemeral daemon's log, would keep files in
  // the worktree open, so neither may be inside it.
  fs::path current = fs::current_path();
  fs::path root;
  try {
    root = findWorkspaceRoot(current);
  } catch (const std::exception&) {
    // Not in a workspace: any daemon can remove it.
  }
  std::error_code ec;
  if (!root.empty() && fs::equivalent(root, folder, ec)) {
    std::cerr << color::red()
              << "error: you are inside this worktree. Run this from another "
                 "folder."
              << color::reset() << std::endl;
    return 1;
  }

  DaemonClient client(resolveDaemonBaseUrl(root));
  nlohmann::json input = {
      {"daemonId", ws.daemonId}, {"workspaceId", ws.id}, {"force", force}};
  auto result = client.mutate("workspaces.worktrees.remove", input);

  if (result.contains("folderError")) {
    std::cerr << color::yellow() << "warning: the worktree is gone from "
              << "Checkpoint, but its folder could not be deleted: "
              << result.value("folderError", "") << color::reset()
              << std::endl;
    return 1;
  }
  std::cout << color::green() << "Worktree removed: " << color::reset()
            << folder.string() << std::endl;
  int released = result.value("releasedClaims", 0);
  if (released > 0) {
    std::cout << "  Released " << released << " checkout(s)." << std::endl;
  }
  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: update check
// ═════════════════════════════════════════════════════════════════

inline int cmdUpdateCheck() {
  // The updater manages a resident daemon install. In headless mode the CLI is
  // updated by re-downloading its release, so there is nothing to talk to.
  std::string baseUrl = tryResidentBaseUrl();
  if (baseUrl.empty()) {
    std::cout << "No resident Checkpoint daemon is running." << std::endl;
    std::cout << color::dim()
              << "  In headless mode, update by re-downloading the latest CLI "
                 "release."
              << color::reset() << std::endl;
    return 0;
  }
  DaemonClient client(baseUrl);

  // Force a fresh poll against GitHub, then read the resulting status.
  client.mutate("updater.checkNow", nlohmann::json::object());
  auto result = client.query("updater.getStatus");
  if (!result.is_object()) {
    std::cerr << "error: daemon returned unexpected updater payload" << std::endl;
    return 1;
  }

  std::string current = result.value("currentVersion", "?");
  std::string latest = result.value("latestVersion", "");
  bool updateAvailable = result.value("updateAvailable", false);
  std::string lastError = result.value("lastError", "");

  if (!lastError.empty()) {
    std::cerr << color::red() << "Last check error: " << lastError
              << color::reset() << std::endl;
  }

  if (updateAvailable) {
    std::cout << color::yellow() << color::bold()
              << "Update available: " << color::reset()
              << current << " → " << color::green() << latest << color::reset()
              << std::endl;
    std::cout << color::dim()
              << "Run `chk update install` to download and apply."
              << color::reset() << std::endl;
    return 0;
  }

  std::cout << color::green() << "Up to date" << color::reset()
            << " (" << current;
  if (!latest.empty() && latest != current) {
    std::cout << ", latest released: " << latest;
  }
  std::cout << ")" << std::endl;
  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: update install
// ═════════════════════════════════════════════════════════════════

inline int cmdUpdateInstall(bool autoYes) {
  std::string baseUrl = tryResidentBaseUrl();
  if (baseUrl.empty()) {
    std::cout << "No resident Checkpoint daemon is running." << std::endl;
    std::cout << color::dim()
              << "  In headless mode, update by re-downloading the latest CLI "
                 "release."
              << color::reset() << std::endl;
    return 0;
  }
  DaemonClient client(baseUrl);

  auto status = client.query("updater.getStatus");
  if (!status.is_object()) {
    std::cerr << "error: daemon returned unexpected updater payload" << std::endl;
    return 1;
  }

  if (!status.value("updateAvailable", false)) {
    std::cout << color::green() << "Already up to date" << color::reset()
              << " (" << status.value("currentVersion", "?") << ")" << std::endl;
    return 0;
  }

  std::string current = status.value("currentVersion", "?");
  std::string latest = status.value("latestVersion", "?");

  if (!autoYes) {
    std::cout << color::yellow() << "Install update " << color::reset()
              << current << " → " << color::green() << latest << color::reset()
              << "?" << std::endl;
    std::cout << "This stops the daemon, tray, and desktop app and runs the "
                 "installer. ["
              << color::bold() << "y" << color::reset() << "/N] ";
    std::cout.flush();
    std::string input;
    std::getline(std::cin, input);
    if (input != "y" && input != "Y" && input != "yes") {
      std::cout << "Cancelled." << std::endl;
      return 0;
    }
  }

  // Skip download if we already have an installer ready.
  bool alreadyDownloaded = !status.value("downloadedInstallerPath", "").empty();

  if (!alreadyDownloaded) {
    std::cout << "Downloading..." << std::endl;
    client.mutate("updater.downloadUpdate", nlohmann::json::object());

    int lastProgress = -1;
    while (true) {
      std::this_thread::sleep_for(std::chrono::milliseconds(500));
      auto cur = client.query("updater.getStatus");
      if (!cur.is_object()) break;

      std::string err = cur.value("lastError", "");
      if (!err.empty()) {
        std::cerr << color::red() << "Download failed: " << err
                  << color::reset() << std::endl;
        return 1;
      }

      int progress = cur.value("downloadProgress", 0);
      bool downloading = cur.value("downloading", false);

      if (progress != lastProgress) {
        std::cout << "\r  " << progress << "%" << std::flush;
        lastProgress = progress;
      }

      if (!downloading &&
          !cur.value("downloadedInstallerPath", "").empty()) {
        std::cout << "\r  100% - done       " << std::endl;
        break;
      }
    }
  } else {
    std::cout << "Update already downloaded, applying..." << std::endl;
  }

  // The daemon spawns the installer detached and then exits, so the RPC may
  // not return cleanly, a connection error here is the expected success path.
  std::cout << "Launching installer..." << std::endl;
  try {
    client.mutate("updater.applyUpdate", nlohmann::json::object());
  } catch (const std::exception& err) {
    std::string msg = err.what();
    if (msg.find("Failed to connect") == std::string::npos) {
      std::cerr << color::red() << "Apply failed: " << msg << color::reset()
                << std::endl;
      return 1;
    }
  }

  std::cout << color::green() << "Installer launched." << color::reset()
            << " The daemon will restart automatically after installation."
            << std::endl;
  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: mcp
// ═════════════════════════════════════════════════════════════════

inline void printMcpStatus(const nlohmann::json& status) {
  bool enabled = status.value("enabled", false);
  bool running = status.value("running", false);
  int port = status.value("port", 0);

  std::cout << "MCP server: ";
  if (enabled && running) {
    std::cout << color::green() << "running" << color::reset();
  } else if (enabled) {
    std::cout << color::yellow() << "enabled (not running)" << color::reset();
  } else {
    std::cout << color::dim() << "disabled" << color::reset();
  }
  std::cout << std::endl;

  if (status.contains("url") && status["url"].is_string()) {
    std::cout << "  URL:  " << status["url"].get<std::string>() << std::endl;
  } else if (port > 0) {
    std::cout << "  Port: " << port << std::endl;
  }

  if (status.contains("lastError") && status["lastError"].is_string()) {
    std::cout << color::red() << "  Last error: "
              << status["lastError"].get<std::string>() << color::reset()
              << std::endl;
  }
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: bug-report (collect a redacted log bundle)
// ═════════════════════════════════════════════════════════════════

/**
 * The daemon to collect from: the resident one when it runs (it holds the
 * workspace state and recent job errors), else an ephemeral daemon scoped to
 * the workspace under the current directory, else a workspace-less one.
 */
inline std::string resolveDiagnosticsBaseUrl() {
  try {
    fs::path root = findWorkspaceRoot(fs::current_path());
    // ~/.checkpoint also has this name; only a real workspace has this file.
    if (fs::exists(root / ".checkpoint" / "workspace.json")) {
      return resolveDaemonBaseUrl(root);
    }
  } catch (...) {
    // Not in a workspace.
  }
  return resolveGlobalDaemonBaseUrl();
}

inline int cmdBugReport() {
  DaemonClient client(resolveDiagnosticsBaseUrl());

  auto result = client.mutate("diagnostics.collectBugReport",
                              nlohmann::json::object());
  if (!result.is_object() || !result.contains("path") ||
      !result["path"].is_string()) {
    std::cerr << "error: daemon returned unexpected bug report payload"
              << std::endl;
    return 1;
  }

  std::cout << color::green() << "Bug report bundle written:" << color::reset()
            << std::endl;
  std::cout << "  " << result["path"].get<std::string>() << std::endl;
  if (result.contains("truncatedLogs") && result["truncatedLogs"].is_array() &&
      !result["truncatedLogs"].empty()) {
    std::cout << color::dim() << "  Older logs were left out to keep it small ("
              << result["truncatedLogs"].size() << " file(s))."
              << color::reset() << std::endl;
  }
  std::cout << color::dim()
            << "Tokens, passwords, email addresses, and your username are "
               "redacted (see README.txt inside). Look it over, then attach it "
               "to your bug report."
            << color::reset() << std::endl;
  return 0;
}

// ═════════════════════════════════════════════════════════════════
//  COMMAND: redact (write a redacted copy of a log file)
// ═════════════════════════════════════════════════════════════════

inline int cmdRedact(const std::string& input, const std::string& output) {
  fs::path inputPath = fs::absolute(fs::path(input));
  if (!fs::exists(inputPath) || !fs::is_regular_file(inputPath)) {
    std::cerr << "error: no such file: " << inputPath.string() << std::endl;
    return 1;
  }

  nlohmann::json body = {{"inputPath", inputPath.string()}};
  if (!output.empty()) {
    body["outputPath"] = fs::absolute(fs::path(output)).string();
  }

  DaemonClient client(resolveGlobalDaemonBaseUrl());
  auto result = client.mutate("diagnostics.redactFile", body);
  if (!result.is_object() || !result.contains("path") ||
      !result["path"].is_string()) {
    std::cerr << "error: daemon returned unexpected redact payload"
              << std::endl;
    return 1;
  }

  std::cout << color::green() << "Redacted copy written:" << color::reset()
            << std::endl;
  std::cout << "  " << result["path"].get<std::string>() << std::endl;
  return 0;
}

inline int cmdMcpStatus() {
  int port = getDaemonPort();
  std::string baseUrl = "http://127.0.0.1:" + std::to_string(port);
  DaemonClient client(baseUrl);

  auto status = client.query("mcp.getStatus");
  if (!status.is_object()) {
    std::cerr << "error: daemon returned unexpected MCP payload" << std::endl;
    return 1;
  }

  printMcpStatus(status);
  return 0;
}

inline int cmdMcpSetEnabled(bool enabled) {
  int port = getDaemonPort();
  std::string baseUrl = "http://127.0.0.1:" + std::to_string(port);
  DaemonClient client(baseUrl);

  nlohmann::json input = {{"enabled", enabled}};
  auto status = client.mutate("mcp.setEnabled", input);
  if (!status.is_object()) {
    std::cerr << "error: daemon returned unexpected MCP payload" << std::endl;
    return 1;
  }

  // The daemon applies the change immediately (no restart needed) and
  // persists it to daemon.json for future daemon starts.
  printMcpStatus(status);
  return 0;
}

}  // namespace checkpoint
