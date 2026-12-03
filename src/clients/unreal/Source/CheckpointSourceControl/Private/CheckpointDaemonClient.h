// Copyright Incanta Games. All Rights Reserved.

#pragma once

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "Serialization/JsonWriter.h"

// Integer daemon-API version this Unreal plugin was built against. Bump
// manually when integrating a newer Checkpoint daemon API. The plugin is
// distributed independently of the bundled clients (cli/desktop/tray), so
// this is decoupled from versions.json at the repo root.
#define UNREAL_DAEMON_API 2

/** A numbered pending changelist, as `workspaces.pending.listChangelists` reports it. */
struct FCheckpointPendingChangelist {
  int32 Id = INDEX_NONE;
  FString Description;
  /** The branch it submits to, as the daemon names it (never empty). */
  FString BranchName;
};

/** The workspace's pending changelists and which staged files are in them. */
struct FCheckpointPendingChangelists {
  TArray<FCheckpointPendingChangelist> Changelists;
  /** Repo-relative path -> id of the changelist it was put in. */
  TMap<FString, int32> Assignments;
  /** Branch name -> draft description of that branch's default changelist. */
  TMap<FString, FString> DefaultDescriptions;

  const FCheckpointPendingChangelist *Find(int32 Id) const {
    return Changelists.FindByPredicate(
      [Id](const FCheckpointPendingChangelist &CL) { return CL.Id == Id; }
    );
  }
};

/**
 * HTTP client for communicating with the Checkpoint daemon's tRPC API.
 * The daemon runs locally and exposes a tRPC HTTP server with superjson
 * transformer.
 */
class FCheckpointDaemonClient {
public:
  FCheckpointDaemonClient();

  /** Set the base daemon URL (e.g. http://127.0.0.1:13010) */
  void SetDaemonUrl(const FString &InUrl);

  /**
   * Call a tRPC query procedure (HTTP GET).
   * @param Path       Dot-separated procedure path (e.g. "auth.getUser")
   * @param Input      Input JSON object (will be wrapped in {"json": ...})
   * @param OutResult  Parsed result data from response
   * @param OutError   Error message if call failed
   * @return true on success
   */
  bool QueryProcedure(
    const FString &Path,
    const TSharedPtr<FJsonObject> &Input,
    TSharedPtr<FJsonObject> &OutResult,
    FString &OutError
  );

  /**
   * Call a tRPC mutation procedure (HTTP POST).
   */
  bool MutateProcedure(
    const FString &Path,
    const TSharedPtr<FJsonObject> &Input,
    TSharedPtr<FJsonObject> &OutResult,
    FString &OutError
  );

  // ---- High-level API methods ----

  /** Get all logged-in users from the daemon */
  bool GetUsers(TArray<TSharedPtr<FJsonValue>> &OutUsers, FString &OutError);

  /** Get the authenticated user for a daemon ID */
  bool GetUser(
    const FString &DaemonId, TSharedPtr<FJsonObject> &OutUser, FString &OutError
  );

  /** List locally tracked workspaces */
  bool GetLocalWorkspaces(
    const FString &DaemonId,
    TArray<TSharedPtr<FJsonValue>> &OutWorkspaces,
    FString &OutError
  );

  /** Get directory contents with file statuses */
  bool GetDirectory(
    const FString &DaemonId,
    const FString &WorkspaceId,
    const FString &RelPath,
    TSharedPtr<FJsonObject> &OutDirectory,
    FString &OutError
  );

  /** Get active claims for files */
  bool GetActiveClaims(
    const FString &DaemonId,
    const FString &WorkspaceId,
    const TArray<FString> &RelPaths,
    TArray<TSharedPtr<FJsonValue>> &OutClaims,
    FString &OutError
  );

  /** Check out a file */
  bool Checkout(
    const FString &DaemonId,
    const FString &WorkspaceId,
    const FString &RelPath,
    /** Branch to claim on. Empty means the workspace's domain root. */
    const FString &BranchName,
    /** Take an exclusive claim even on a file the repo treats as mergeable. */
    bool bForceExclusive,
    FString &OutError
  );

  /** Undo a file checkout */
  bool UndoCheckout(
    const FString &DaemonId,
    const FString &WorkspaceId,
    const FString &RelPath,
    FString &OutError
  );

  /**
   * Stage `Paths` onto `BranchName` and submit that branch's staged changes.
   *
   * The daemon derives the changelist contents from the staged set, so there
   * is no modification list to pass. Shelving is gone entirely.
   *
   * With a `ChangelistId`, the paths are staged into that numbered pending
   * changelist instead and exactly its files are submitted; its own branch is
   * the target and `BranchName` is ignored.
   */
  bool Submit(
    const FString &DaemonId,
    const FString &WorkspaceId,
    const FString &Message,
    const TArray<FString> &Paths,
    /** Empty means the workspace's domain root. */
    const FString &BranchName,
    bool bKeepCheckedOut,
    FString &OutError,
    /** INDEX_NONE submits the branch's default changelist. */
    int32 ChangelistId = INDEX_NONE
  );

  /**
   * Stage `Paths` and point their claims at the target branch.
   *
   * With a `ChangelistId` the files go into that numbered pending changelist
   * and its branch is the target. With INDEX_NONE they go into the default
   * changelist of `BranchName`, leaving any numbered one they were in.
   */
  bool Stage(
    const FString &DaemonId,
    const FString &WorkspaceId,
    const TArray<FString> &Paths,
    /** Empty means the workspace's domain root. */
    const FString &BranchName,
    int32 ChangelistId,
    FString &OutError
  );

  /**
   * Unstage `Paths`, taking them out of whatever changelist they were in. An
   * untracked file goes back to being ignored by submit.
   */
  bool Unstage(
    const FString &DaemonId,
    const FString &WorkspaceId,
    const TArray<FString> &Paths,
    FString &OutError
  );

  /** List the workspace's numbered pending changelists and assignments. */
  bool ListChangelists(
    const FString &DaemonId,
    const FString &WorkspaceId,
    FCheckpointPendingChangelists &OutChangelists,
    FString &OutError
  );

  /** Create an empty numbered pending changelist. */
  bool CreateChangelist(
    const FString &DaemonId,
    const FString &WorkspaceId,
    const FString &Description,
    /** Empty means the workspace's domain root. */
    const FString &BranchName,
    FCheckpointPendingChangelist &OutChangelist,
    FString &OutError
  );

  /**
   * Set a changelist's description: a numbered one by `ChangelistId`, or with
   * INDEX_NONE the default changelist of `BranchName`.
   */
  bool SetChangelistDescription(
    const FString &DaemonId,
    const FString &WorkspaceId,
    const FString &Description,
    int32 ChangelistId,
    /** Empty means the workspace's domain root. */
    const FString &BranchName,
    FString &OutError
  );

  /**
   * Delete a numbered pending changelist. Its files stay staged and return
   * to their branch's default changelist.
   */
  bool DeleteChangelist(
    const FString &DaemonId,
    const FString &WorkspaceId,
    int32 ChangelistId,
    FString &OutError
  );

  /**
   * Checks whether the branch the workspace syncs was merged or deleted on
   * the server. Sets OutMessage to the daemon's explanation when it was, and
   * empties it when not.
   */
  bool GetMissingBranchMessage(
    const FString &DaemonId,
    const FString &WorkspaceId,
    FString &OutMessage,
    FString &OutError
  );

  /** Pull/sync workspace to latest */
  bool Pull(
    const FString &DaemonId,
    const FString &WorkspaceId,
    const TArray<FString> *FilePaths,
    FString &OutError
  );

  /** Get changelist history */
  bool GetHistory(
    const FString &DaemonId,
    const FString &WorkspaceId,
    TArray<TSharedPtr<FJsonValue>> &OutHistory,
    FString &OutError
  );

  /** Get file-specific history */
  bool GetFileHistory(
    const FString &DaemonId,
    const FString &WorkspaceId,
    const FString &RelPath,
    TArray<TSharedPtr<FJsonValue>> &OutHistory,
    FString &OutError
  );

  /** Diff a file against head version */
  bool DiffFile(
    const FString &DaemonId,
    const FString &WorkspaceId,
    const FString &RelPath,
    FString &OutLeft,
    FString &OutRight,
    FString &OutError
  );

  /** Refresh workspace state */
  bool RefreshWorkspace(
    const FString &DaemonId, const FString &WorkspaceId, FString &OutError
  );

  /**
   * Refresh workspace and get all pending changes.
   * Returns file paths (relative) mapped to their status int.
   */
  bool GetPendingChanges(
    const FString &DaemonId,
    const FString &WorkspaceId,
    TMap<FString, int32> &OutFileStatuses,
    FString &OutError
  );

  /**
   * Refresh workspace and get every pending file as the daemon reports it
   * (`status`, `staged`, `claims`, ...), keyed by relative path.
   */
  bool GetPendingFiles(
    const FString &DaemonId,
    const FString &WorkspaceId,
    TMap<FString, TSharedPtr<FJsonObject>> &OutFiles,
    FString &OutError
  );

  /**
   * Get a historical file cached on disk via fileHistoryDiff.
   * Returns the local cache path and whether the file is binary.
   */
  bool GetFileAtChangelist(
    const FString &DaemonId,
    const FString &WorkspaceId,
    const FString &RelPath,
    int32 ChangelistNumber,
    FString &OutCachePath,
    bool &bOutIsBinary,
    FString &OutError
  );

  /**
   * Revert files to their head version (restores content + undoes checkout).
   */
  bool RevertFiles(
    const FString &DaemonId,
    const FString &WorkspaceId,
    const TArray<FString> &RelPaths,
    FString &OutError
  );

  /**
   * Revert the pending changes whose content is identical to their head
   * version, leaving the rest alone. Considers every pending change when
   * bAllPending is set, otherwise only RelPaths. OutReverted receives the
   * workspace-relative paths that were reverted.
   */
  bool RevertUnchanged(
    const FString &DaemonId,
    const FString &WorkspaceId,
    const TArray<FString> &RelPaths,
    bool bAllPending,
    TArray<FString> &OutReverted,
    FString &OutError
  );

  // ---- Settings / Workspace-creation API ----

  /**
   * Fetch the daemon's published version info. The plugin compares its
   * UNREAL_DAEMON_API constant against OutMinDaemonApi to decide whether
   * it's compatible.
   *
   * @param OutClientVersion   Daemon's user-facing semver (informational)
   * @param OutDaemonApi       Daemon's current daemon_api integer
   * @param OutMinDaemonApi    Minimum daemon_api a connecting client must speak
   * @param OutError           Error message if call failed
   * @return true on success
   */
  bool CheckVersion(
    FString &OutClientVersion,
    int32 &OutDaemonApi,
    int32 &OutMinDaemonApi,
    FString &OutError
  );

  /**
   * Initiate device-code login flow for a new account.
   * Returns the device code and URL the user must visit.
   * The daemon keeps polling in the background; call GetUser()
   * once the user has completed the browser flow.
   */
  bool Login(
    const FString &Endpoint,
    const FString &DaemonId,
    FString &OutCode,
    FString &OutUrl,
    FString &OutError
  );

  /** List organizations accessible to an account */
  bool ListOrgs(
    const FString &DaemonId,
    TArray<TSharedPtr<FJsonValue>> &OutOrgs,
    FString &OutError
  );

  /** List repositories in an organization */
  bool ListRepos(
    const FString &DaemonId,
    const FString &OrgId,
    TArray<TSharedPtr<FJsonValue>> &OutRepos,
    FString &OutError
  );

  /** Create a new repository in an organization */
  bool CreateRepo(
    const FString &DaemonId,
    const FString &OrgId,
    const FString &RepoName,
    TSharedPtr<FJsonObject> &OutRepo,
    FString &OutError
  );

  /** Create a workspace (registers with daemon + server) */
  bool CreateWorkspace(
    const FString &DaemonId,
    const FString &RepoId,
    const FString &Name,
    const FString &LocalPath,
    const FString &DefaultBranchName,
    TSharedPtr<FJsonObject> &OutWorkspace,
    FString &OutError
  );

private:
  FString DaemonUrl;

  /**
   * Make a synchronous HTTP request and return the response.
   * Blocks until complete or timeout.
   */
  bool DoHttpRequest(
    const FString &Verb,
    const FString &Url,
    const FString &Body,
    FString &OutResponse,
    int32 &OutResponseCode
  );

  /** Build a GET URL with tRPC query parameters */
  FString BuildQueryUrl(
    const FString &ProcedurePath, const TSharedPtr<FJsonObject> &Input
  );

  /** Build the JSON body for a tRPC mutation */
  FString BuildMutationBody(const TSharedPtr<FJsonObject> &Input);

  /** Parse a tRPC response and extract the data */
  bool ParseTrpcResponse(
    const FString &ResponseBody,
    TSharedPtr<FJsonObject> &OutData,
    FString &OutError
  );

  /** Serialize a JSON object to a compact string */
  static FString JsonToString(const TSharedPtr<FJsonObject> &JsonObj);

  /**
   * Poll a background job until it completes or fails.
   * @param JobId   The job ID returned by submit/pull mutations
   * @param OutResult  The job result data (if completed)
   * @param OutError   Error message (if failed)
   * @return true if job completed successfully
   */
  bool PollJob(
    const FString &JobId, TSharedPtr<FJsonObject> &OutResult, FString &OutError
  );
};
