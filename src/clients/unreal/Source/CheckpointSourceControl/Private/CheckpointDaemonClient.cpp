// Copyright Incanta Games. All Rights Reserved.

#include "CheckpointDaemonClient.h"

#include "CheckpointSourceControlModule.h"
#include "GenericPlatform/GenericPlatformHttp.h"
#include "HttpManager.h"
#include "HttpModule.h"
#include "Interfaces/IHttpRequest.h"
#include "Interfaces/IHttpResponse.h"

FCheckpointDaemonClient::FCheckpointDaemonClient() :
  DaemonUrl(TEXT("http://127.0.0.1:13010")) {}

void FCheckpointDaemonClient::SetDaemonUrl(const FString &InUrl) {
  DaemonUrl = InUrl;
}

FString FCheckpointDaemonClient::JsonToString(
  const TSharedPtr<FJsonObject> &JsonObj
) {
  FString Output;
  auto Writer =
    TJsonWriterFactory<TCHAR, TCondensedJsonPrintPolicy<TCHAR>>::Create(&Output
    );
  FJsonSerializer::Serialize(JsonObj.ToSharedRef(), Writer);
  return Output;
}

FString FCheckpointDaemonClient::BuildQueryUrl(
  const FString &ProcedurePath, const TSharedPtr<FJsonObject> &Input
) {
  FString Url = DaemonUrl / ProcedurePath;
  if (Input.IsValid()) {
    TSharedPtr<FJsonObject> Wrapped = MakeShareable(new FJsonObject());
    Wrapped->SetObjectField(TEXT("json"), Input);
    FString InputJson = JsonToString(Wrapped);
    Url += TEXT("?input=") + FGenericPlatformHttp::UrlEncode(InputJson);
  }
  return Url;
}

FString FCheckpointDaemonClient::BuildMutationBody(
  const TSharedPtr<FJsonObject> &Input
) {
  TSharedPtr<FJsonObject> Wrapped = MakeShareable(new FJsonObject());
  if (Input.IsValid()) {
    Wrapped->SetObjectField(TEXT("json"), Input);
  } else {
    Wrapped->SetObjectField(TEXT("json"), MakeShareable(new FJsonObject()));
  }
  return JsonToString(Wrapped);
}

bool FCheckpointDaemonClient::ParseTrpcResponse(
  const FString &ResponseBody,
  TSharedPtr<FJsonObject> &OutData,
  FString &OutError
) {
  TSharedPtr<FJsonObject> ResponseJson;
  auto Reader = TJsonReaderFactory<>::Create(ResponseBody);
  if (!FJsonSerializer::Deserialize(Reader, ResponseJson) ||
      !ResponseJson.IsValid()) {
    OutError = TEXT("Failed to parse JSON response from daemon");
    return false;
  }

  // Check for tRPC error
  const TSharedPtr<FJsonObject> *ErrorObj;
  if (ResponseJson->TryGetObjectField(TEXT("error"), ErrorObj)) {
    // Try to get nested json.message for superjson format
    const TSharedPtr<FJsonObject> *ErrorJsonObj;
    if ((*ErrorObj)->TryGetObjectField(TEXT("json"), ErrorJsonObj)) {
      (*ErrorJsonObj)->TryGetStringField(TEXT("message"), OutError);
    }
    if (OutError.IsEmpty()) {
      (*ErrorObj)->TryGetStringField(TEXT("message"), OutError);
    }
    if (OutError.IsEmpty()) {
      OutError = TEXT("Unknown daemon error");
    }
    return false;
  }

  // Extract result.data.json
  const TSharedPtr<FJsonObject> *ResultObj;
  if (ResponseJson->TryGetObjectField(TEXT("result"), ResultObj)) {
    const TSharedPtr<FJsonObject> *DataObj;
    if ((*ResultObj)->TryGetObjectField(TEXT("data"), DataObj)) {
      const TSharedPtr<FJsonObject> *JsonObj;
      if ((*DataObj)->TryGetObjectField(TEXT("json"), JsonObj)) {
        OutData = *JsonObj;
        return true;
      }
      // Procedures that return a bare array (history.get, history.file,
      // getClaimsForFiles) come back wrapped as { "items": [...] }, since
      // callers only take an object.
      const TArray<TSharedPtr<FJsonValue>> *JsonArray;
      if ((*DataObj)->TryGetArrayField(TEXT("json"), JsonArray)) {
        OutData = MakeShareable(new FJsonObject());
        OutData->SetArrayField(TEXT("items"), *JsonArray);
        return true;
      }
      // Some endpoints may return data directly without json wrapper
      OutData = *DataObj;
      return true;
    }
  }

  OutError = TEXT("Unexpected response format from daemon");
  return false;
}

bool FCheckpointDaemonClient::DoHttpRequest(
  const FString &Verb,
  const FString &Url,
  const FString &Body,
  FString &OutResponse,
  int32 &OutResponseCode
) {
  TSharedRef<IHttpRequest, ESPMode::ThreadSafe> HttpRequest =
    FHttpModule::Get().CreateRequest();
  HttpRequest->SetURL(Url);
  HttpRequest->SetVerb(Verb);
  HttpRequest->SetHeader(TEXT("Content-Type"), TEXT("application/json"));

  if (!Body.IsEmpty()) {
    HttpRequest->SetContentAsString(Body);
  }

  TAtomic<bool> bCompleted(false);
  FString ResponseBody;
  int32 ResponseCode = 0;

  HttpRequest->OnProcessRequestComplete().BindLambda(
    [&bCompleted, &ResponseBody, &ResponseCode](
      FHttpRequestPtr, FHttpResponsePtr Response, bool bConnectedSuccessfully
    ) {
      if (bConnectedSuccessfully && Response.IsValid()) {
        ResponseBody = Response->GetContentAsString();
        ResponseCode = Response->GetResponseCode();
      } else {
        ResponseCode = 0;
      }
      bCompleted = true;
    }
  );

  HttpRequest->ProcessRequest();

  // Block until the request completes
  const double TimeoutSeconds = 30.0;
  const double StartTime = FPlatformTime::Seconds();
  while (!bCompleted) {
    if (IsInGameThread()) {
      FHttpModule::Get().GetHttpManager().Tick(0.01f);
    }
    FPlatformProcess::Sleep(0.01f);
    if (FPlatformTime::Seconds() - StartTime > TimeoutSeconds) {
      HttpRequest->CancelRequest();
      UE_LOG(
        LogCheckpointSourceControl,
        Warning,
        TEXT("HTTP request timed out: %s"),
        *Url
      );
      OutResponseCode = 0;
      return false;
    }
  }

  OutResponse = ResponseBody;
  OutResponseCode = ResponseCode;
  return ResponseCode >= 200 && ResponseCode < 300;
}

bool FCheckpointDaemonClient::QueryProcedure(
  const FString &Path,
  const TSharedPtr<FJsonObject> &Input,
  TSharedPtr<FJsonObject> &OutResult,
  FString &OutError
) {
  FString Url = BuildQueryUrl(Path, Input);
  FString ResponseBody;
  int32 ResponseCode = 0;

  if (!DoHttpRequest(TEXT("GET"), Url, FString(), ResponseBody, ResponseCode)) {
    if (ResponseBody.IsEmpty()) {
      OutError = FString::Printf(
        TEXT("Failed to connect to Checkpoint daemon at %s (HTTP %d)"),
        *DaemonUrl,
        ResponseCode
      );
    } else {
      // Try to parse error from response
      ParseTrpcResponse(ResponseBody, OutResult, OutError);
    }
    return false;
  }

  return ParseTrpcResponse(ResponseBody, OutResult, OutError);
}

bool FCheckpointDaemonClient::MutateProcedure(
  const FString &Path,
  const TSharedPtr<FJsonObject> &Input,
  TSharedPtr<FJsonObject> &OutResult,
  FString &OutError
) {
  FString Url = DaemonUrl / Path;
  FString Body = BuildMutationBody(Input);
  FString ResponseBody;
  int32 ResponseCode = 0;

  if (!DoHttpRequest(TEXT("POST"), Url, Body, ResponseBody, ResponseCode)) {
    if (ResponseBody.IsEmpty()) {
      OutError = FString::Printf(
        TEXT("Failed to connect to Checkpoint daemon at %s (HTTP %d)"),
        *DaemonUrl,
        ResponseCode
      );
    } else {
      ParseTrpcResponse(ResponseBody, OutResult, OutError);
    }
    return false;
  }

  return ParseTrpcResponse(ResponseBody, OutResult, OutError);
}

bool FCheckpointDaemonClient::PollJob(
  const FString &JobId, TSharedPtr<FJsonObject> &OutResult, FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("jobId"), JobId);

  while (true) {
    TSharedPtr<FJsonObject> StatusResult;
    FString StatusError;
    if (!QueryProcedure(
          TEXT("jobs.getStatus"), Input, StatusResult, StatusError
        )) {
      OutError =
        FString::Printf(TEXT("Failed to poll job status: %s"), *StatusError);
      return false;
    }

    if (!StatusResult.IsValid()) {
      OutError = TEXT("Invalid job status response");
      return false;
    }

    FString Status;
    StatusResult->TryGetStringField(TEXT("status"), Status);

    if (Status == TEXT("completed")) {
      const TSharedPtr<FJsonObject> *ResultObj;
      if (StatusResult->TryGetObjectField(TEXT("result"), ResultObj)) {
        OutResult = *ResultObj;
      }
      return true;
    }

    if (Status == TEXT("failed")) {
      StatusResult->TryGetStringField(TEXT("error"), OutError);
      if (OutError.IsEmpty()) {
        OutError = TEXT("Job failed with unknown error");
      }
      return false;
    }

    FPlatformProcess::Sleep(0.5f);
  }
}

// ---- High-level API methods ----

bool FCheckpointDaemonClient::CheckVersion(
  FString &OutClientVersion,
  int32 &OutDaemonApi,
  int32 &OutMinDaemonApi,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Result;
  if (!QueryProcedure(TEXT("version.check"), nullptr, Result, OutError)) {
    return false;
  }

  if (Result.IsValid()) {
    Result->TryGetStringField(TEXT("clientVersion"), OutClientVersion);
    Result->TryGetNumberField(TEXT("daemonApi"), OutDaemonApi);
    Result->TryGetNumberField(TEXT("minDaemonApi"), OutMinDaemonApi);
    return true;
  }

  OutError = TEXT("Unexpected response format for version.check");
  return false;
}

bool FCheckpointDaemonClient::GetUsers(
  TArray<TSharedPtr<FJsonValue>> &OutUsers, FString &OutError
) {
  TSharedPtr<FJsonObject> Result;
  if (!QueryProcedure(TEXT("auth.getUsers"), nullptr, Result, OutError)) {
    return false;
  }

  if (Result.IsValid()) {
    const TArray<TSharedPtr<FJsonValue>> *UsersArray;
    if (Result->TryGetArrayField(TEXT("users"), UsersArray)) {
      OutUsers = *UsersArray;
      return true;
    }
  }

  OutError = TEXT("Unexpected response format for getUsers");
  return false;
}

bool FCheckpointDaemonClient::GetUser(
  const FString &DaemonId, TSharedPtr<FJsonObject> &OutUser, FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);

  TSharedPtr<FJsonObject> Result;
  if (!QueryProcedure(TEXT("auth.getUser"), Input, Result, OutError)) {
    return false;
  }

  if (Result.IsValid()) {
    const TSharedPtr<FJsonObject> *UserObj;
    if (Result->TryGetObjectField(TEXT("user"), UserObj)) {
      OutUser = *UserObj;
      return true;
    }
  }

  OutError = TEXT("Unexpected response format for getUser");
  return false;
}

bool FCheckpointDaemonClient::GetLocalWorkspaces(
  const FString &DaemonId,
  TArray<TSharedPtr<FJsonValue>> &OutWorkspaces,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);

  TSharedPtr<FJsonObject> Result;
  if (!QueryProcedure(TEXT("workspaces.ops.list.local"), Input, Result, OutError)) {
    return false;
  }

  if (Result.IsValid()) {
    const TArray<TSharedPtr<FJsonValue>> *WsArray;
    if (Result->TryGetArrayField(TEXT("workspaces"), WsArray)) {
      OutWorkspaces = *WsArray;
      return true;
    }
  }

  OutError = TEXT("Unexpected response format for list.local");
  return false;
}

bool FCheckpointDaemonClient::GetDirectory(
  const FString &DaemonId,
  const FString &WorkspaceId,
  const FString &RelPath,
  TSharedPtr<FJsonObject> &OutDirectory,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);
  Input->SetStringField(TEXT("path"), RelPath);

  return QueryProcedure(
    TEXT("workspaces.pending.getDirectory"), Input, OutDirectory, OutError
  );
}

bool FCheckpointDaemonClient::GetActiveClaims(
  const FString &DaemonId,
  const FString &WorkspaceId,
  const TArray<FString> &RelPaths,
  TArray<TSharedPtr<FJsonValue>> &OutClaims,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);

  TArray<TSharedPtr<FJsonValue>> PathsArray;
  for (const FString &Path : RelPaths) {
    PathsArray.Add(MakeShareable(new FJsonValueString(Path)));
  }
  Input->SetArrayField(TEXT("filePaths"), PathsArray);

  TSharedPtr<FJsonObject> Result;
  if (!MutateProcedure(
        TEXT("workspaces.pending.getClaimsForFiles"), Input, Result, OutError
      )) {
    return false;
  }

  // getClaimsForFiles returns a bare array, which ParseTrpcResponse wraps.
  if (Result.IsValid()) {
    const TArray<TSharedPtr<FJsonValue>> *ClaimsArray;
    if (Result->TryGetArrayField(TEXT("items"), ClaimsArray)) {
      OutClaims = *ClaimsArray;
      return true;
    }
  }

  OutClaims.Empty();
  return true;
}

bool FCheckpointDaemonClient::Checkout(
  const FString &DaemonId,
  const FString &WorkspaceId,
  const FString &RelPath,
  const FString &BranchName,
  bool bForceExclusive,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);
  Input->SetStringField(TEXT("path"), RelPath);
  Input->SetBoolField(TEXT("forceExclusive"), bForceExclusive);
  if (!BranchName.IsEmpty()) {
    Input->SetStringField(TEXT("branchName"), BranchName);
  }

  TSharedPtr<FJsonObject> Result;
  return MutateProcedure(TEXT("workspaces.pending.checkout"), Input, Result, OutError);
}

bool FCheckpointDaemonClient::UndoCheckout(
  const FString &DaemonId,
  const FString &WorkspaceId,
  const FString &RelPath,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);
  Input->SetStringField(TEXT("path"), RelPath);

  TSharedPtr<FJsonObject> Result;
  return MutateProcedure(
    TEXT("workspaces.pending.releaseClaim"), Input, Result, OutError
  );
}

bool FCheckpointDaemonClient::Stage(
  const FString &DaemonId,
  const FString &WorkspaceId,
  const TArray<FString> &Paths,
  const FString &BranchName,
  int32 ChangelistId,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);
  TArray<TSharedPtr<FJsonValue>> PathValues;
  for (const FString &Path : Paths) {
    PathValues.Add(MakeShareable(new FJsonValueString(Path)));
  }
  Input->SetArrayField(TEXT("paths"), PathValues);
  if (!BranchName.IsEmpty()) {
    Input->SetStringField(TEXT("branchName"), BranchName);
  }
  // Null is explicit on purpose: it takes the files out of any numbered
  // changelist they were in, back into their branch's default one.
  if (ChangelistId >= 0) {
    Input->SetNumberField(TEXT("changelistId"), ChangelistId);
  } else {
    Input->SetField(TEXT("changelistId"), MakeShareable(new FJsonValueNull()));
  }

  TSharedPtr<FJsonObject> Result;
  return MutateProcedure(
    TEXT("workspaces.pending.stage"), Input, Result, OutError
  );
}

bool FCheckpointDaemonClient::Unstage(
  const FString &DaemonId,
  const FString &WorkspaceId,
  const TArray<FString> &Paths,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);
  TArray<TSharedPtr<FJsonValue>> PathValues;
  for (const FString &Path : Paths) {
    PathValues.Add(MakeShareable(new FJsonValueString(Path)));
  }
  Input->SetArrayField(TEXT("paths"), PathValues);

  TSharedPtr<FJsonObject> Result;
  return MutateProcedure(
    TEXT("workspaces.pending.unstage"), Input, Result, OutError
  );
}

bool FCheckpointDaemonClient::Submit(
  const FString &DaemonId,
  const FString &WorkspaceId,
  const FString &Message,
  const TArray<FString> &Paths,
  const FString &BranchName,
  bool bKeepCheckedOut,
  FString &OutError,
  int32 ChangelistId
) {
  // Submit sends exactly what is staged for a branch and takes no file list,
  // so stage the caller's paths first. Staging also points each file's claim
  // at that branch, which is what makes "staged here" and "destined for this
  // branch" the same fact.
  if (Paths.Num() > 0) {
    if (!Stage(DaemonId, WorkspaceId, Paths, BranchName, ChangelistId, OutError)) {
      return false;
    }
  }

  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);
  Input->SetStringField(TEXT("message"), Message);
  Input->SetBoolField(TEXT("keepCheckedOut"), bKeepCheckedOut);
  if (ChangelistId >= 0) {
    Input->SetNumberField(TEXT("changelistId"), ChangelistId);
  } else if (!BranchName.IsEmpty()) {
    Input->SetStringField(TEXT("branchName"), BranchName);
  }

  TSharedPtr<FJsonObject> Result;
  if (!MutateProcedure(TEXT("workspaces.pending.submit"), Input, Result, OutError)) {
    return false;
  }

  FString JobId;
  if (!Result.IsValid() || !Result->TryGetStringField(TEXT("jobId"), JobId)) {
    OutError = TEXT("No job ID returned from submit");
    return false;
  }

  TSharedPtr<FJsonObject> JobResult;
  return PollJob(JobId, JobResult, OutError);
}

namespace {
  /** Read a changelist object as the daemon sends it. */
  FCheckpointPendingChangelist
  ParsePendingChangelist(const TSharedPtr<FJsonObject> &Obj) {
    FCheckpointPendingChangelist Changelist;
    Obj->TryGetNumberField(TEXT("id"), Changelist.Id);
    Obj->TryGetStringField(TEXT("description"), Changelist.Description);
    Obj->TryGetStringField(TEXT("branchName"), Changelist.BranchName);
    return Changelist;
  }
}

bool FCheckpointDaemonClient::ListChangelists(
  const FString &DaemonId,
  const FString &WorkspaceId,
  FCheckpointPendingChangelists &OutChangelists,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);

  TSharedPtr<FJsonObject> Result;
  if (!QueryProcedure(
        TEXT("workspaces.pending.listChangelists"), Input, Result, OutError
      )) {
    return false;
  }

  if (!Result.IsValid()) {
    OutError = TEXT("Unexpected response format for listChangelists");
    return false;
  }

  const TArray<TSharedPtr<FJsonValue>> *ChangelistsArray;
  if (Result->TryGetArrayField(TEXT("changelists"), ChangelistsArray)) {
    for (const auto &Value : *ChangelistsArray) {
      const TSharedPtr<FJsonObject> *Obj;
      if (Value->TryGetObject(Obj)) {
        OutChangelists.Changelists.Add(ParsePendingChangelist(*Obj));
      }
    }
  }

  const TSharedPtr<FJsonObject> *AssignmentsObj;
  if (Result->TryGetObjectField(TEXT("assignments"), AssignmentsObj)) {
    for (const auto &Pair : (*AssignmentsObj)->Values) {
      int32 Id = INDEX_NONE;
      if (Pair.Value->TryGetNumber(Id)) {
        OutChangelists.Assignments.Add(FString(*Pair.Key),Id);
      }
    }
  }

  const TSharedPtr<FJsonObject> *DescriptionsObj;
  if (Result->TryGetObjectField(TEXT("defaultDescriptions"), DescriptionsObj)) {
    for (const auto &Pair : (*DescriptionsObj)->Values) {
      FString Description;
      if (Pair.Value->TryGetString(Description)) {
        OutChangelists.DefaultDescriptions.Add(FString(*Pair.Key),Description);
      }
    }
  }

  return true;
}

bool FCheckpointDaemonClient::CreateChangelist(
  const FString &DaemonId,
  const FString &WorkspaceId,
  const FString &Description,
  const FString &BranchName,
  FCheckpointPendingChangelist &OutChangelist,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);
  Input->SetStringField(TEXT("description"), Description);
  if (!BranchName.IsEmpty()) {
    Input->SetStringField(TEXT("branchName"), BranchName);
  }

  TSharedPtr<FJsonObject> Result;
  if (!MutateProcedure(
        TEXT("workspaces.pending.createChangelist"), Input, Result, OutError
      )) {
    return false;
  }

  if (!Result.IsValid()) {
    OutError = TEXT("Unexpected response format for createChangelist");
    return false;
  }

  OutChangelist = ParsePendingChangelist(Result);
  if (OutChangelist.Id < 0) {
    OutError = TEXT("No changelist id returned from createChangelist");
    return false;
  }
  return true;
}

bool FCheckpointDaemonClient::SetChangelistDescription(
  const FString &DaemonId,
  const FString &WorkspaceId,
  const FString &Description,
  int32 ChangelistId,
  const FString &BranchName,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);
  Input->SetStringField(TEXT("description"), Description);
  if (ChangelistId >= 0) {
    Input->SetNumberField(TEXT("changelistId"), ChangelistId);
  } else if (!BranchName.IsEmpty()) {
    Input->SetStringField(TEXT("branchName"), BranchName);
  }

  TSharedPtr<FJsonObject> Result;
  return MutateProcedure(
    TEXT("workspaces.pending.setChangelistDescription"), Input, Result, OutError
  );
}

bool FCheckpointDaemonClient::DeleteChangelist(
  const FString &DaemonId,
  const FString &WorkspaceId,
  int32 ChangelistId,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);
  Input->SetNumberField(TEXT("changelistId"), ChangelistId);

  TSharedPtr<FJsonObject> Result;
  return MutateProcedure(
    TEXT("workspaces.pending.deleteChangelist"), Input, Result, OutError
  );
}

bool FCheckpointDaemonClient::Pull(
  const FString &DaemonId,
  const FString &WorkspaceId,
  const TArray<FString> *FilePaths,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);
  Input->SetField(TEXT("changelistId"), MakeShareable(new FJsonValueNull()));

  if (FilePaths && FilePaths->Num() > 0) {
    TArray<TSharedPtr<FJsonValue>> PathsArray;
    for (const FString &Path : *FilePaths) {
      PathsArray.Add(MakeShareable(new FJsonValueString(Path)));
    }
    Input->SetArrayField(TEXT("filePaths"), PathsArray);
  } else {
    Input->SetField(TEXT("filePaths"), MakeShareable(new FJsonValueNull()));
  }

  TSharedPtr<FJsonObject> Result;
  if (!MutateProcedure(TEXT("workspaces.sync.pull"), Input, Result, OutError)) {
    return false;
  }

  FString JobId;
  if (!Result.IsValid() || !Result->TryGetStringField(TEXT("jobId"), JobId)) {
    OutError = TEXT("No job ID returned from pull");
    return false;
  }

  TSharedPtr<FJsonObject> JobResult;
  return PollJob(JobId, JobResult, OutError);
}

bool FCheckpointDaemonClient::GetMissingBranchMessage(
  const FString &DaemonId,
  const FString &WorkspaceId,
  FString &OutMessage,
  FString &OutError
) {
  OutMessage.Empty();

  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);
  Input->SetBoolField(TEXT("forceRefresh"), true);

  TSharedPtr<FJsonObject> Result;
  if (!QueryProcedure(
        TEXT("workspaces.sync.getSyncStatus"), Input, Result, OutError
      )) {
    return false;
  }

  const TSharedPtr<FJsonObject> *Missing;
  if (Result.IsValid() &&
      Result->TryGetObjectField(TEXT("missingBranch"), Missing) &&
      Missing->IsValid()) {
    (*Missing)->TryGetStringField(TEXT("message"), OutMessage);
  }
  return true;
}

bool FCheckpointDaemonClient::GetHistory(
  const FString &DaemonId,
  const FString &WorkspaceId,
  TArray<TSharedPtr<FJsonValue>> &OutHistory,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);

  TSharedPtr<FJsonObject> Result;
  if (!QueryProcedure(TEXT("workspaces.history.get"), Input, Result, OutError)) {
    return false;
  }

  // The history endpoint returns a bare array, which ParseTrpcResponse wraps.
  if (Result.IsValid()) {
    const TArray<TSharedPtr<FJsonValue>> *HistArray;
    if (Result->TryGetArrayField(TEXT("items"), HistArray)) {
      OutHistory = *HistArray;
      return true;
    }
  }

  OutHistory.Empty();
  return true;
}

bool FCheckpointDaemonClient::GetFileHistory(
  const FString &DaemonId,
  const FString &WorkspaceId,
  const FString &RelPath,
  TArray<TSharedPtr<FJsonValue>> &OutHistory,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);
  Input->SetStringField(TEXT("filePath"), RelPath);
  Input->SetNumberField(TEXT("count"), 50);

  TSharedPtr<FJsonObject> Result;
  if (!QueryProcedure(
        TEXT("workspaces.history.file"), Input, Result, OutError
      )) {
    return false;
  }

  // A bare array of file changes, which ParseTrpcResponse wraps.
  if (Result.IsValid()) {
    const TArray<TSharedPtr<FJsonValue>> *HistArray;
    if (Result->TryGetArrayField(TEXT("items"), HistArray)) {
      OutHistory = *HistArray;
      return true;
    }
  }

  OutHistory.Empty();
  return true;
}

bool FCheckpointDaemonClient::DiffFile(
  const FString &DaemonId,
  const FString &WorkspaceId,
  const FString &RelPath,
  FString &OutLeft,
  FString &OutRight,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);
  Input->SetStringField(TEXT("path"), RelPath);

  TSharedPtr<FJsonObject> Result;
  if (!QueryProcedure(TEXT("workspaces.pending.diffFile"), Input, Result, OutError)) {
    return false;
  }

  if (Result.IsValid()) {
    Result->TryGetStringField(TEXT("left"), OutLeft);
    Result->TryGetStringField(TEXT("right"), OutRight);
    return true;
  }

  OutError = TEXT("Unexpected response format for diffFile");
  return false;
}

bool FCheckpointDaemonClient::RefreshWorkspace(
  const FString &DaemonId, const FString &WorkspaceId, FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);

  TSharedPtr<FJsonObject> Result;
  return QueryProcedure(TEXT("workspaces.pending.refresh"), Input, Result, OutError);
}

bool FCheckpointDaemonClient::GetPendingChanges(
  const FString &DaemonId,
  const FString &WorkspaceId,
  TMap<FString, int32> &OutFileStatuses,
  FString &OutError
) {
  TMap<FString, TSharedPtr<FJsonObject>> Files;
  if (!GetPendingFiles(DaemonId, WorkspaceId, Files, OutError)) {
    return false;
  }

  for (const auto &Pair : Files) {
    int32 Status = 0;
    Pair.Value->TryGetNumberField(TEXT("status"), Status);
    OutFileStatuses.Add(FString(*Pair.Key),Status);
  }

  return true;
}

bool FCheckpointDaemonClient::GetPendingFiles(
  const FString &DaemonId,
  const FString &WorkspaceId,
  TMap<FString, TSharedPtr<FJsonObject>> &OutFiles,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);

  TSharedPtr<FJsonObject> Result;
  if (!QueryProcedure(TEXT("workspaces.pending.refresh"), Input, Result, OutError)) {
    return false;
  }

  if (!Result.IsValid()) {
    OutError = TEXT("Unexpected response format for refresh");
    return false;
  }

  // Parse the files map from the response: { files: { [relPath]: File } }
  const TSharedPtr<FJsonObject> *FilesObj;
  if (Result->TryGetObjectField(TEXT("files"), FilesObj)) {
    for (const auto &Pair : (*FilesObj)->Values) {
      const TSharedPtr<FJsonObject> *FileObj;
      if (Pair.Value->TryGetObject(FileObj)) {
        OutFiles.Add(FString(*Pair.Key),*FileObj);
      }
    }
  }

  return true;
}

bool FCheckpointDaemonClient::GetFileAtChangelist(
  const FString &DaemonId,
  const FString &WorkspaceId,
  const FString &RelPath,
  int32 ChangelistNumber,
  FString &OutCachePath,
  bool &bOutIsBinary,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);
  Input->SetStringField(TEXT("filePath"), RelPath);
  Input->SetNumberField(TEXT("changelistNumber"), ChangelistNumber);

  TSharedPtr<FJsonObject> Result;
  if (!QueryProcedure(
        TEXT("workspaces.history.readFileAtChangelist"), Input, Result, OutError
      )) {
    return false;
  }

  if (!Result.IsValid()) {
    OutError = TEXT("Unexpected response format for readFileAtChangelist");
    return false;
  }

  Result->TryGetStringField(TEXT("cachePath"), OutCachePath);
  Result->TryGetBoolField(TEXT("isBinary"), bOutIsBinary);
  return true;
}

bool FCheckpointDaemonClient::RevertFiles(
  const FString &DaemonId,
  const FString &WorkspaceId,
  const TArray<FString> &RelPaths,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);

  TArray<TSharedPtr<FJsonValue>> PathsArray;
  for (const FString &RelPath : RelPaths) {
    PathsArray.Add(MakeShareable(new FJsonValueString(RelPath)));
  }
  Input->SetArrayField(TEXT("filePaths"), PathsArray);

  TSharedPtr<FJsonObject> Result;
  return MutateProcedure(
    TEXT("workspaces.pending.revertFiles"), Input, Result, OutError
  );
}

bool FCheckpointDaemonClient::RevertUnchanged(
  const FString &DaemonId,
  const FString &WorkspaceId,
  const TArray<FString> &RelPaths,
  bool bAllPending,
  TArray<FString> &OutReverted,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("workspaceId"), WorkspaceId);

  // Leaving filePaths out asks the daemon to consider every pending change.
  if (!bAllPending) {
    TArray<TSharedPtr<FJsonValue>> PathsArray;
    for (const FString &RelPath : RelPaths) {
      PathsArray.Add(MakeShareable(new FJsonValueString(RelPath)));
    }
    Input->SetArrayField(TEXT("filePaths"), PathsArray);
  }

  TSharedPtr<FJsonObject> Result;
  if (!MutateProcedure(
        TEXT("workspaces.pending.revertUnchanged"), Input, Result, OutError
      )) {
    return false;
  }

  const TArray<TSharedPtr<FJsonValue>> *Reverted = nullptr;
  if (Result.IsValid() && Result->TryGetArrayField(TEXT("reverted"), Reverted)) {
    for (const auto &Value : *Reverted) {
      OutReverted.Add(Value->AsString());
    }
  }
  return true;
}

// ---- Settings / Workspace-creation API ----

bool FCheckpointDaemonClient::Login(
  const FString &Endpoint,
  const FString &DaemonId,
  FString &OutCode,
  FString &OutUrl,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("endpoint"), Endpoint);
  Input->SetStringField(TEXT("daemonId"), DaemonId);

  TSharedPtr<FJsonObject> Result;
  if (!MutateProcedure(TEXT("auth.login"), Input, Result, OutError)) {
    return false;
  }

  if (!Result.IsValid()) {
    OutError = TEXT("Unexpected response from auth.login");
    return false;
  }

  Result->TryGetStringField(TEXT("code"), OutCode);
  Result->TryGetStringField(TEXT("url"), OutUrl);
  return true;
}

bool FCheckpointDaemonClient::ListOrgs(
  const FString &DaemonId,
  TArray<TSharedPtr<FJsonValue>> &OutOrgs,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);

  TSharedPtr<FJsonObject> Result;
  if (!QueryProcedure(TEXT("orgs.list"), Input, Result, OutError)) {
    return false;
  }

  if (Result.IsValid()) {
    const TArray<TSharedPtr<FJsonValue>> *Arr;
    if (Result->TryGetArrayField(TEXT("orgs"), Arr)) {
      OutOrgs = *Arr;
    }
  }
  return true;
}

bool FCheckpointDaemonClient::ListRepos(
  const FString &DaemonId,
  const FString &OrgId,
  TArray<TSharedPtr<FJsonValue>> &OutRepos,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("orgId"), OrgId);

  TSharedPtr<FJsonObject> Result;
  if (!QueryProcedure(TEXT("repos.list"), Input, Result, OutError)) {
    return false;
  }

  if (Result.IsValid()) {
    const TArray<TSharedPtr<FJsonValue>> *Arr;
    if (Result->TryGetArrayField(TEXT("repos"), Arr)) {
      OutRepos = *Arr;
    }
  }
  return true;
}

bool FCheckpointDaemonClient::CreateRepo(
  const FString &DaemonId,
  const FString &OrgId,
  const FString &RepoName,
  TSharedPtr<FJsonObject> &OutRepo,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("orgId"), OrgId);
  Input->SetStringField(TEXT("name"), RepoName);

  TSharedPtr<FJsonObject> Result;
  if (!MutateProcedure(TEXT("repos.create"), Input, Result, OutError)) {
    return false;
  }

  if (Result.IsValid()) {
    const TSharedPtr<FJsonObject> *RepoObj;
    if (Result->TryGetObjectField(TEXT("repo"), RepoObj)) {
      OutRepo = *RepoObj;
    }
  }
  return true;
}

bool FCheckpointDaemonClient::CreateWorkspace(
  const FString &DaemonId,
  const FString &RepoId,
  const FString &Name,
  const FString &LocalPath,
  const FString &DefaultBranchName,
  TSharedPtr<FJsonObject> &OutWorkspace,
  FString &OutError
) {
  TSharedPtr<FJsonObject> Input = MakeShareable(new FJsonObject());
  Input->SetStringField(TEXT("daemonId"), DaemonId);
  Input->SetStringField(TEXT("repoId"), RepoId);
  Input->SetStringField(TEXT("name"), Name);
  Input->SetStringField(TEXT("path"), LocalPath);
  Input->SetStringField(TEXT("defaultBranchName"), DefaultBranchName);

  TSharedPtr<FJsonObject> Result;
  if (!MutateProcedure(TEXT("workspaces.ops.create"), Input, Result, OutError)) {
    return false;
  }

  if (Result.IsValid()) {
    const TSharedPtr<FJsonObject> *WsObj;
    if (Result->TryGetObjectField(TEXT("workspace"), WsObj)) {
      OutWorkspace = *WsObj;
    }
  }
  return true;
}
