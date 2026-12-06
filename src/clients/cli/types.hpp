#pragma once

#include <cstdint>
#include <map>
#include <nlohmann/json.hpp>
#include <string>
#include <vector>

namespace checkpoint {

// ─── FileType ────────────────────────────────────────────────────

enum class FileType : int {
  Unknown = 0,
  Directory = 1,
  Text = 2,
  Binary = 3,
  Symlink = 4,
};

// ─── FileStatus ──────────────────────────────────────────────────

enum class FileStatus : int {
  Unknown = 0,
  NotInWorkspaceRoot = 1,
  Local = 2,
  // Reserved: the daemon no longer reports it. A new file is added by staging
  // it, so it stays Local with `staged` set.
  Added = 3,
  Renamed = 4,
  Deleted = 5,
  Ignored = 6,
  HiddenChanges = 7,
  ReadOnlyControlled = 8,
  WritableControlled = 9,
  ChangedNotCheckedOut = 10,
  ChangedCheckedOut = 11,
  NotChangedCheckedOut = 12,
  Conflicted = 13,
  Artifact = 14,
  MergeConflict = 15,
};

inline std::string fileStatusToString(FileStatus status) {
  switch (status) {
    case FileStatus::Unknown:
      return "unknown";
    case FileStatus::NotInWorkspaceRoot:
      return "not in workspace";
    case FileStatus::Local:
      return "local (untracked)";
    case FileStatus::Renamed:
      return "renamed";
    case FileStatus::Deleted:
      return "deleted";
    case FileStatus::Ignored:
      return "ignored";
    case FileStatus::HiddenChanges:
      return "hidden";
    case FileStatus::ReadOnlyControlled:
      return "controlled (read-only)";
    case FileStatus::WritableControlled:
      return "controlled (writable)";
    case FileStatus::ChangedNotCheckedOut:
      return "modified (not checked out)";
    case FileStatus::ChangedCheckedOut:
      return "modified (checked out)";
    case FileStatus::NotChangedCheckedOut:
      return "checked out (unchanged)";
    case FileStatus::Conflicted:
      return "conflicted";
    case FileStatus::Artifact:
      return "artifact";
    case FileStatus::MergeConflict:
      return "merge conflict";
    default:
      return "unknown";
  }
}

inline std::string fileStatusSymbol(FileStatus status) {
  switch (status) {
    case FileStatus::Local:
      return "?";
    case FileStatus::Renamed:
      return "R";
    case FileStatus::Deleted:
      return "D";
    case FileStatus::ChangedNotCheckedOut:
      return "M";
    case FileStatus::ChangedCheckedOut:
      return "M";
    case FileStatus::NotChangedCheckedOut:
      return "C";
    case FileStatus::Conflicted:
      return "!";
    case FileStatus::MergeConflict:
      return "!";
    default:
      return " ";
  }
}

// ─── File ────────────────────────────────────────────────────────

struct FileInfo {
  std::string path;
  int type = 0;
  int64_t size = 0;
  double modifiedAt = 0;
  int status = 0;
  std::string id;
  int changelist = 0;
  /** Ready for the next submit. Separate from which branch it goes to. */
  bool staged = false;
  /** Branch this file's work is destined for; empty means the domain root. */
  std::string claimBranch;
  /** True when someone else's exclusive claim blocks this file. */
  bool blocked = false;
  /** A symbolic link or junction, which `status` prints as one. */
  bool isLink = false;
  /** What the link points to, as stored in it. */
  std::string linkTarget;
};

inline void from_json(const nlohmann::json& j, FileInfo& f) {
  f.path = j.value("path", "");
  f.type = j.value("type", 0);
  f.size = j.value("size", (int64_t)0);
  f.modifiedAt = j.value("modifiedAt", 0.0);
  f.status = j.value("status", 0);
  f.staged = j.value("staged", false);
  if (j.contains("claims") && j["claims"].is_array() && !j["claims"].empty()) {
    const auto& claims = j["claims"];
    f.blocked = claims[0].value("blocking", false);
    // Same rule as the daemon's destinedBranch: the open claim is where the
    // file is being worked on now; a submitted one is where earlier work went.
    const nlohmann::json* destined = &claims[0];
    for (const auto& claim : claims) {
      if (claim.is_object() && claim.value("state", "") == "OPEN") {
        destined = &claim;
        break;
      }
    }
    if (destined->contains("branchName") && (*destined)["branchName"].is_string()) {
      f.claimBranch = (*destined)["branchName"].get<std::string>();
    }
  }
  if (j.contains("id") && !j["id"].is_null()) {
    f.id = j["id"].get<std::string>();
  }
  if (j.contains("changelist") && !j["changelist"].is_null()) {
    f.changelist = j["changelist"].get<int>();
  }
  if (j.contains("link") && j["link"].is_object()) {
    f.isLink = true;
    f.linkTarget = j["link"].value("target", "");
  }
}

// ─── PendingChanges ──────────────────────────────────────────────

struct PendingChanges {
  int numChanges = 0;
  std::map<std::string, FileInfo> files;
};

inline void from_json(const nlohmann::json& j, PendingChanges& pc) {
  pc.numChanges = j.value("numChanges", 0);
  if (j.contains("files") && j["files"].is_object()) {
    for (auto& [key, val] : j["files"].items()) {
      FileInfo fi;
      from_json(val, fi);
      pc.files[key] = fi;
    }
  }
}

// ─── Pending changelists ─────────────────────────────────────────

/**
 * A numbered, workspace-local grouping of staged files (Perforce-style). Its
 * id is never a server changelist number.
 */
struct PendingChangelist {
  int id = 0;
  std::string description;
  /** The branch it submits to: the domain root or an active overlay. */
  std::string branchName;
  /** Milliseconds since the epoch. */
  int64_t createdAt = 0;
};

inline void from_json(const nlohmann::json& j, PendingChangelist& cl) {
  cl.id = j.value("id", 0);
  cl.description = j.value("description", "");
  cl.branchName = j.value("branchName", "");
  cl.createdAt = j.value("createdAt", (int64_t)0);
}

struct PendingChangelistState {
  std::vector<PendingChangelist> changelists;
  /** Repo-relative path to the id of the changelist it is in. */
  std::map<std::string, int> assignments;
  /** Draft description of each branch's default changelist. */
  std::map<std::string, std::string> defaultDescriptions;

  const PendingChangelist* find(int id) const {
    for (const auto& cl : changelists) {
      if (cl.id == id) return &cl;
    }
    return nullptr;
  }
};

inline void from_json(const nlohmann::json& j, PendingChangelistState& s) {
  if (j.contains("changelists") && j["changelists"].is_array()) {
    for (const auto& entry : j["changelists"]) {
      PendingChangelist cl;
      from_json(entry, cl);
      s.changelists.push_back(cl);
    }
  }
  if (j.contains("assignments") && j["assignments"].is_object()) {
    for (const auto& [path, id] : j["assignments"].items()) {
      if (id.is_number_integer()) s.assignments[path] = id.get<int>();
    }
  }
  if (j.contains("defaultDescriptions") && j["defaultDescriptions"].is_object()) {
    for (const auto& [branch, desc] : j["defaultDescriptions"].items()) {
      if (desc.is_string()) s.defaultDescriptions[branch] = desc.get<std::string>();
    }
  }
}

/** The branch a staged file is going to: its claim's, else the domain root. */
inline std::string destinedBranch(const FileInfo& file,
                                  const std::string& domainBranchName) {
  return file.claimBranch.empty() ? domainBranchName : file.claimBranch;
}

/**
 * Which numbered changelist a staged file is in, or 0 for its branch's
 * default. Mirrors the daemon: an assignment to a changelist on another
 * branch does not count.
 */
inline int changelistOf(const std::string& path, const FileInfo& file,
                        const PendingChangelistState& state,
                        const std::string& domainBranchName) {
  auto it = state.assignments.find(path);
  if (it == state.assignments.end()) return 0;
  const PendingChangelist* cl = state.find(it->second);
  if (!cl) return 0;
  return cl->branchName == destinedBranch(file, domainBranchName) ? cl->id : 0;
}

// ─── Workspace ───────────────────────────────────────────────────

struct WorkspaceConfig {
  std::string id;
  std::string repoId;
  /** Domain-root branch the tree is materialized from. */
  std::string domainBranchName;
  /** Feature branches overlaid on the tree; empty is the ordinary case. */
  std::vector<std::string> activeBranches;
  std::string workspaceName;
  std::string localPath;
  std::string daemonId;
};

inline void from_json(const nlohmann::json& j, WorkspaceConfig& ws) {
  ws.id = j.value("id", "");
  ws.repoId = j.value("repoId", "");
  // `branchName` is the pre-multi-branch key. The daemon deletes it on load,
  // but read it as a fallback so a config written by an older daemon still
  // names a branch instead of rendering empty.
  ws.domainBranchName = j.value("domainBranchName", j.value("branchName", ""));
  ws.activeBranches.clear();
  if (j.contains("activeBranches") && j["activeBranches"].is_array()) {
    for (const auto& b : j["activeBranches"]) {
      if (b.is_string()) ws.activeBranches.push_back(b.get<std::string>());
    }
  }
  ws.workspaceName = j.value("workspaceName", "");
  ws.localPath = j.value("localPath", "");
  ws.daemonId = j.value("daemonId", "");
}

// ─── Changelist (history entry) ──────────────────────────────────

struct Changelist {
  int number = 0;
  std::string message;
  std::string createdAt;
  int parentNumber = 0;
  struct {
    std::string email;
    std::string name;
    std::string username;
  } user;
};

inline void from_json(const nlohmann::json& j, Changelist& cl) {
  cl.number = j.value("number", 0);
  cl.message = j.value("message", "");
  cl.createdAt = j.value("createdAt", "");
  if (j.contains("parentNumber") && !j["parentNumber"].is_null()) {
    cl.parentNumber = j["parentNumber"].get<int>();
  }
  if (j.contains("user") && j["user"].is_object()) {
    auto& u = j["user"];
    cl.user.email = u.value("email", "");
    cl.user.name = u.value("name", "");
    cl.user.username = u.value("username", "");
  }
}

// ─── Branch ──────────────────────────────────────────────────────

struct Branch {
  std::string name;
  std::string type;
  bool archived = false;
  int headNumber = 0;
  std::string parentBranchName;
};

inline void from_json(const nlohmann::json& j, Branch& b) {
  b.name = j.value("name", "");
  b.type = j.value("type", "");
  b.archived = j.value("archived", false);
  b.headNumber = j.value("headNumber", 0);
  if (j.contains("parentBranchName") && !j["parentBranchName"].is_null()) {
    b.parentBranchName = j["parentBranchName"].get<std::string>();
  }
}

// ─── SyncStatus ──────────────────────────────────────────────────

struct SyncStatus {
  bool upToDate = true;
  int localChangelistNumber = 0;
  int remoteHeadNumber = 0;
  int changelistsBehind = 0;
  std::vector<int> changelistsToPull;
  std::string checkedAt;
  // Set when the branch this workspace syncs was merged or deleted on the
  // server. Nothing pulls until the workspace switches to missingSwitchTo;
  // missingMessage is the daemon's explanation, printed as is.
  std::string missingBranch;
  std::string missingSwitchTo;
  std::string missingMessage;
  // Set while the daemon cannot watch the workspace until the user raises a
  // system limit (Linux's inotify watch limit). watcherFix holds the commands
  // that raise it; both are the daemon's text, printed as is.
  std::string watcherMessage;
  std::vector<std::string> watcherFix;
};

inline void from_json(const nlohmann::json& j, SyncStatus& ss) {
  ss.upToDate = j.value("upToDate", true);
  ss.localChangelistNumber = j.value("localChangelistNumber", 0);
  ss.remoteHeadNumber = j.value("remoteHeadNumber", 0);
  ss.changelistsBehind = j.value("changelistsBehind", 0);
  if (j.contains("changelistsToPull") && j["changelistsToPull"].is_array()) {
    ss.changelistsToPull = j["changelistsToPull"].get<std::vector<int>>();
  }
  ss.checkedAt = j.value("checkedAt", "");
  if (j.contains("missingBranch") && j["missingBranch"].is_object()) {
    const auto& m = j["missingBranch"];
    ss.missingBranch = m.value("name", "");
    ss.missingSwitchTo = m.value("switchTo", "");
    ss.missingMessage = m.value("message", "");
  }
  if (j.contains("watcherIssue") && j["watcherIssue"].is_object()) {
    const auto& w = j["watcherIssue"];
    ss.watcherMessage = w.value("message", "");
    if (w.contains("fix") && w["fix"].is_array()) {
      for (const auto& line : w["fix"]) {
        if (line.is_string()) ss.watcherFix.push_back(line.get<std::string>());
      }
    }
  }
}

// ─── Helpers ─────────────────────────────────────────────────────

// Safely get a string from JSON, returning defaultVal for missing or null keys.
inline std::string jsonStr(const nlohmann::json& j, const char* key, const std::string& defaultVal = "") {
  if (j.contains(key) && j[key].is_string()) {
    return j[key].get<std::string>();
  }
  return defaultVal;
}

// ─── User ────────────────────────────────────────────────────────

struct User {
  std::string id;
  std::string email;
  std::string name;
  std::string username;
  std::string daemonId;
  std::string endpoint;
};

inline void from_json(const nlohmann::json& j, User& u) {
  u.id = jsonStr(j, "id");
  u.email = jsonStr(j, "email");
  u.name = jsonStr(j, "name");
  u.username = jsonStr(j, "username");
  u.daemonId = jsonStr(j, "daemonId");
  u.endpoint = jsonStr(j, "endpoint");
}

// ─── Org ─────────────────────────────────────────────────────────

struct OrgRepoSummary {
  std::string id;
  std::string name;
};

inline void from_json(const nlohmann::json& j, OrgRepoSummary& r) {
  r.id = j.value("id", "");
  r.name = j.value("name", "");
}

struct Org {
  std::string id;
  std::string name;
  std::vector<OrgRepoSummary> repos;
};

inline void from_json(const nlohmann::json& j, Org& o) {
  o.id = j.value("id", "");
  o.name = j.value("name", "");
  if (j.contains("repos") && j["repos"].is_array()) {
    for (auto& entry : j["repos"]) {
      OrgRepoSummary r;
      from_json(entry, r);
      o.repos.push_back(r);
    }
  }
}

// ─── Repo ────────────────────────────────────────────────────────

struct Repo {
  std::string id;
  std::string name;
  std::string orgId;
  bool isPublic = false;
};

inline void from_json(const nlohmann::json& j, Repo& r) {
  r.id = j.value("id", "");
  r.name = j.value("name", "");
  r.orgId = j.value("orgId", "");
  r.isPublic = j.value("public", false);
}

}  // namespace checkpoint
